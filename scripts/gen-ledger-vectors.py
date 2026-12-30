#!/usr/bin/env python3
"""Reference vectors for ducat's ledger journal, computed with Python's standard library from
docs/explanation/ledger-design.md ("Accounts, balances and the journal", "Idempotency",
"Pending transactions",
"Reversals", "The two dates", "Storage", "Rounding residuals", "Exchange", "UTXO" but not its
lots, "Book values" but not revaluation), independently of ducat's TypeScript:

- a journal takes transactions one by one. It applies the rules of a transaction (accounts are
  non-empty segments joined by ':' with no ECMAScript white space at a segment's ends; no zero leg;
  each currency sums to zero; a real date and, if there, a real instant; a `key` and a `follows`
  of the right shape), then the check of a commit, and stores all of it or nothing;
- the check of a commit takes what a store found for the transaction. It refuses an answer that
  is not what was asked for or that contradicts itself; then idempotency by id and by effective
  key (`key`, or else the id); then `recorded` (required, and not before the last stored), then
  the chart (every account typed by the longest prefix of whole segments), then `follows` (the
  target is there, the legs are its exact reversal, nothing follows it yet, and `effective` is
  not before its own);
- a balance sums the legs of an account and everything under it, in the transactions that the
  `effective` and `recorded` bounds include, per currency in the order the currencies first appear
  among those legs, and is signed by the type of the account asked for;
- the trial balance has a row per account and currency, sorted by UTF-16 code units, the net in
  `debit` or `credit`, and totals per currency;
- a hold is a transaction marked `pending`, perhaps with a time it `expires`. It is stored and not
  posted: balances and the trial balance leave it out. It has legs, no notes and follows nothing.
  A capture, void or expiry `follows` it, at most one of them; a void and an expiry have no legs,
  notes or rates, and a capture has a leg;
- what is available in an account is its balance less the legs of open holds that lower it, those
  against the normal side of the account asked for, each in full;
- a chart entry may set floors. One holds for each account by its exact name. A plain transaction
  or a hold that lowers what is available there, to below the floor, is refused; what follows
  another transaction, and history replayed, is not asked;
- residual notes are what rounding left out. A transaction has a leg or a note; notes take no part
  in the zero rule or the reports, are part of the content, are negated by a reversal, and both
  their accounts are typed. What is carried for `on`, `account` and a currency is the exact sum of
  the stored notes of exactly that pair;
- a commit may expect carried amounts. After idempotency and `follows`, one that differs refuses it.
  A store lists the feature `residuals` to be given any of this;
- a transaction may keep the rates it was converted at, plain JSON with every rule a rate has; they
  are part of the content, as text, a reversal has none, and a store lists `rates` to be given them;
- an exchange converts an amount once, at one rate, into the currency of the rate's `to`: legs
  through a trading account that balance each currency, and a note of what rounding left out;
- settling posts the whole minor units of a carried amount, toward zero, to `on` and `account`,
  notes them and expects the amount it was computed from;
- a leg may make an output or spend one. An account the chart marks `outputs` takes only such legs,
  an output in its normal sign, and no residual note; no other account takes any. A spend names a
  stored output that is neither spent nor locked, repeats its account and metadata, is exactly its
  negation and is not effective before it. A hold's spends lock, and what resolves it releases;
  a capture that involves outputs has the hold's legs exactly; a reversal spends what was made and
  makes again what was spent;
- `unspent` lists the outputs of an account and those under it that are neither spent nor locked,
  in the order stored;
- `select` takes outputs in the order given, or the largest first, until a positive target is
  reached; `selectExact` searches them, largest first, for a set that is the target, one output
  looked at a step, up to a limit; `provenance` walks from an output to what it came from;
- a leg may carry a book value, what its amount is carried at in one reporting currency. Where one
  does, every leg in another currency has one, signed as its amount or zero, a leg in that currency
  none, all are in that one currency and they sum to zero. A journal names the currency and refuses
  books without it or in another (`book`, after the chart). `carrying` sums the posted amounts and
  books of one account and currency, and is unknown if a leg there has no book. The average cost of
  a part is the book times the part over the quantity, rounded once. A spend negates the stored
  output's book too.

    spec/vectors/ledger/journal.json
    spec/vectors/ledger/commit.json
    spec/vectors/ledger/settle.json
    spec/vectors/ledger/exchange.json
    spec/vectors/ledger/select.json
    spec/vectors/ledger/book.json
    spec/vectors/ledger/invoice.json
    spec/vectors/ledger/statements.json (XML and Decimal model in statement_vectors.py,
                                        MT940 in mt940_vectors.py, OFX in ofx_vectors.py)

checked by test/spec.test.ts.

Deterministic: regenerate with
    python3 scripts/gen-ledger-vectors.py
and check that nothing changed with --check.
"""
import datetime
import json
import math
import random
import re
import sys
from fractions import Fraction

sys.dont_write_bytecode = True  # no __pycache__ in scripts/
from spec_vectors import ISO4217_PUBLISHED, file_text, vector_path, write_or_check  # noqa: E402
from statement_vectors import statement_rows  # noqa: E402
from mt940_vectors import mt940_rows  # noqa: E402
from ofx_vectors import ofx_rows  # noqa: E402

SEED = 20261226
GENERATOR_VERSION = "4"
EXPONENT = {"EUR": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
# ECMAScript's WhiteSpace and LineTerminator, which String.prototype.trim removes
WHITE_SPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
AMOUNT = re.compile(r"-?[0-9]+(?:\.[0-9]+)?", re.ASCII)
# an exact amount's one written form is in lowest terms; a reader takes any of this shape
EXACT = re.compile(r"-?(?:0|[1-9][0-9]*)/(?:0|[1-9][0-9]*)", re.ASCII)
FEATURES = {"residuals", "rates", "pending", "floors", "outputs", "book", "revalues"}
# the kinds of `follows` that resolve a hold
RESOLVES = ("captures", "voids", "expires")
# what ratio() reads: a decimal, or one over another
DECIMAL = re.compile(r"[+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?", re.ASCII)
RATE_FIELDS = ("from", "to", "rate", "source", "asOf", "availableAt", "validUntil", "type", "quote", "derivedFrom")
DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", re.ASCII)
INSTANT = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.[0-9]{3}Z", re.ASCII)
DEFAULT_CHART = {
    "assets": "asset",
    "liabilities": "liability",
    "equity": "equity",
    "income": "income",
    "expenses": "expense",
}
DEBIT_NORMAL = {"asset", "expense"}


class Refused(Exception):
    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


def valid_account(name: str) -> bool:
    return all(part != "" and part == part.strip(WHITE_SPACE) for part in name.split(":"))


def check_date(text):
    if not isinstance(text, str):
        raise Refused("type")
    if not DATE.fullmatch(text):
        raise Refused("range")
    year, month, day = (int(part) for part in text.split("-"))
    # year 0 is a leap year, like 2000; datetime starts at year 1
    try:
        datetime.date(year or 2000, month, day)
    except ValueError:
        raise Refused("range") from None


def check_instant(text):
    if not isinstance(text, str):
        raise Refused("type")
    match = INSTANT.fullmatch(text)
    if not match:
        raise Refused("range")
    check_date(match.group(1))
    if int(match.group(2)) > 23 or int(match.group(3)) > 59 or int(match.group(4)) > 59:
        raise Refused("range")


def read_follows(data) -> tuple:
    if not isinstance(data, dict) or set(data) - {"kind", "id"}:
        raise Refused("type")
    kind, target = data.get("kind"), data.get("id")
    if not isinstance(kind, str) or not isinstance(target, str):
        raise Refused("type")
    if kind not in ("reverses", *RESOLVES) or target == "":
        raise Refused("range")
    return (kind, target)


def exact_text(value: Fraction) -> str:
    return f"{value.numerator}/{value.denominator}"


def read_exact(data) -> tuple:
    """The currency and value of an exact amount's JSON form."""
    if not isinstance(data, dict) or set(data) - {"amount", "currency"}:
        raise Refused("type")
    text, currency = data.get("amount"), data.get("currency")
    if not isinstance(text, str) or not isinstance(currency, str):
        raise Refused("type")
    if currency not in EXPONENT or not EXACT.fullmatch(text):
        raise Refused("range")
    numerator, denominator = (int(part) for part in text.split("/"))
    if denominator == 0:
        raise Refused("range")
    return currency, Fraction(numerator, denominator)


def read_pair(data) -> tuple:
    """`on`, `account`, currency and value of a note or of an expectation."""
    if not isinstance(data, dict) or set(data) - {"on", "account", "amount"}:
        raise Refused("type")
    names = [data.get("on"), data.get("account")]
    if not all(isinstance(name, str) for name in names):
        raise Refused("type")
    if not all(valid_account(name) for name in names):
        raise Refused("range")
    return (*names, *read_exact(data.get("amount")))


def read_note(data) -> tuple:
    on, account, currency, value = read_pair(data)
    if value == 0 or on == account:
        raise Refused("range")
    return on, account, currency, value


def read_sums(data) -> list:
    """A list of carried amounts, one for a pair and currency at most."""
    if not isinstance(data, list):
        raise Refused("type")
    entries = [read_pair(item) for item in data]
    if len({entry[:3] for entry in entries}) != len(entries):
        raise Refused("range")
    return entries


def read_expect(data) -> list:
    if data is None:
        return []
    if not isinstance(data, dict) or set(data) - {"carried"}:
        raise Refused("type")
    return read_sums(data["carried"]) if "carried" in data else []


def read_number(text: str) -> Fraction:
    """What `ratio()` reads: a decimal of at most 1,000 places and exponent, or one of its texts
    over another, split at the first '/'."""
    slash = text.find("/")
    if slash > 0:
        num, den = read_number(text[:slash]), read_number(text[slash + 1 :])
        if den == 0:
            raise Refused("range")
        return num / den
    if not DECIMAL.fullmatch(text):
        raise Refused("range")
    mantissa, _, exponent = text.lower().partition("e")
    places = len(mantissa.partition(".")[2]) - int(exponent or 0)
    if abs(int(exponent or 0)) > 1000 or places > 1000:
        raise Refused("range")
    return Fraction(text)


def read_ratio(text) -> Fraction:
    """A positive rate from the text of one."""
    if not isinstance(text, str):
        raise Refused("type")
    value = read_number(text)
    if value <= 0:
        raise Refused("range")
    return value


def check_time(text):
    if not isinstance(text, str):
        raise Refused("type")
    (check_instant if "T" in text else check_date)(text)


def check_quote(quote, rate: Fraction):
    if not isinstance(quote, dict) or set(quote) - {"rate", "per", "inverted"}:
        raise Refused("type")
    published = read_ratio(quote.get("rate"))
    per, inverted = quote.get("per", 1), quote.get("inverted", False)
    if not isinstance(per, (int, float)) or isinstance(per, bool) or not isinstance(inverted, bool):
        raise Refused("type")
    if per != int(per) or per <= 0 or per > 2**53 - 1:
        raise Refused("range")
    if (per / published if inverted else published / per) != rate:
        raise Refused("range")


def read_rate(data, depth=0) -> dict:
    """A rate as `toJSON()` writes it, with every rule it has, and its fields in one order."""
    if not isinstance(data, dict) or set(data) - set(RATE_FIELDS):
        raise Refused("type")
    for name in ("from", "to"):
        if not isinstance(data.get(name), str):
            raise Refused("type")
        if data[name] == "":
            raise Refused("range")
    value = read_ratio(data.get("rate"))
    for name in ("source", "type"):
        if name in data and not isinstance(data[name], str):
            raise Refused("type")
    for name in ("asOf", "availableAt", "validUntil"):
        if name in data:
            check_time(data[name])
    if "quote" in data:
        check_quote(data["quote"], value)
    kept = {name: data[name] for name in RATE_FIELDS[:-2] if name in data}
    if "quote" in data:
        quote = data["quote"]
        kept["quote"] = {name: quote[name] for name in ("rate", "per", "inverted") if name in quote}
    if "derivedFrom" in data:
        inputs = data["derivedFrom"]
        if not isinstance(inputs, list):
            raise Refused("type")
        if inputs:
            if depth == 100:
                raise Refused("range")
            kept["derivedFrom"] = [read_rate(item, depth + 1) for item in inputs]
    return kept


def read_pending(data) -> tuple:
    """When a hold expires, or None; in a tuple, so that no hold and no expiry differ."""
    if not isinstance(data, dict) or set(data) - {"expires"}:
        raise Refused("type")
    if "expires" in data:
        check_instant(data["expires"])
    return (data.get("expires"),)


def read_metadata(data) -> tuple:
    """Metadata as sorted pairs; none and `{}` are the same."""
    if not isinstance(data, dict) or not all(isinstance(value, str) for value in data.values()):
        raise Refused("type")
    return tuple(sorted(data.items()))


def read_mark(leg: dict):
    """What a leg makes or spends: ("output", None, metadata), ("spends", id, metadata) or None."""
    if set(leg) - {"account", "amount", "book", "revalues", "output", "spends"}:
        raise Refused("type")
    if "output" in leg and "spends" in leg:
        raise Refused("range")
    for kind, known in (("output", {"metadata"}), ("spends", {"id", "metadata"})):
        if kind not in leg:
            continue
        mark = leg[kind]
        if not isinstance(mark, dict) or set(mark) - known:
            raise Refused("type")
        named = None
        if kind == "spends":
            named = mark.get("id")
            if not isinstance(named, str):
                raise Refused("type")
            if named == "":
                raise Refused("range")
        return kind, named, read_metadata(mark.get("metadata", {}))
    return None


def read_book(data, currency: str, value: Fraction) -> tuple:
    """A leg's book value: its currency, value and scale, signed as the amount or zero."""
    into, figure = read_money(data)
    if figure * value < 0 or into == currency:
        raise Refused("range")
    return into, figure, max(EXPONENT[into], len(data["amount"].partition(".")[2]))


def read_revalues(leg: dict, currency: str, mark) -> str | None:
    """The currency a leg revalues: a known one, not its amount's, with nothing else beside it."""
    if "revalues" not in leg:
        return None
    code = leg["revalues"]
    check_currency(code)
    if code == currency or "book" in leg or mark is not None:
        raise Refused("range")
    return code


def decimals(text: str) -> int:
    return len(text.partition(".")[2])


def read_transaction(data: dict) -> dict:
    """A transaction's JSON form, with every rule a transaction has."""
    check_date(data["effective"])
    if "recorded" in data:
        check_instant(data["recorded"])
    if "key" in data:
        if not isinstance(data["key"], str):
            raise Refused("type")
        if data["key"] == "":
            raise Refused("range")
    follows = read_follows(data["follows"]) if "follows" in data else None
    notes = data.get("residuals", [])
    if not isinstance(notes, list):
        raise Refused("type")
    notes = [read_note(item) for item in notes]
    rates = data.get("rates", [])
    if not isinstance(rates, list):
        raise Refused("type")
    rates = [read_rate(item) for item in rates]
    pending = read_pending(data["pending"]) if "pending" in data else None
    kind = None if follows is None else follows[0]
    if rates and kind == "reverses":
        raise Refused("range")
    if data["id"] == "":
        raise Refused("range")
    if pending is not None:
        if notes or follows is not None:
            raise Refused("range")
        if pending[0] is not None and data.get("recorded") is not None and pending[0] <= data["recorded"]:
            raise Refused("range")
    if kind in ("voids", "expires"):
        if data["legs"] or notes or rates:
            raise Refused("range")
    elif not data["legs"] and (kind == "captures" or not notes):
        raise Refused("range")
    legs, marks, sums, spent, books, revalued = [], [], {}, set(), [], []
    for leg in data["legs"]:
        account, text, currency = leg["account"], leg["amount"]["amount"], leg["amount"]["currency"]
        assert AMOUNT.fullmatch(text), text
        value = Fraction(text)
        if not valid_account(account) or value == 0:
            raise Refused("range")
        scale = max(EXPONENT[currency], len(text.partition(".")[2]))
        legs.append((account, currency, value, scale))
        sums[currency] = sums.get(currency, 0) + value
        books.append(read_book(leg["book"], currency, value) if "book" in leg else None)
        mark = read_mark(leg)
        marks.append(mark)
        revalued.append(read_revalues(leg, currency, mark))
        if mark is not None and mark[0] == "spends":
            if mark[1] in spent:
                raise Refused("range")
            spent.add(mark[1])
    if any(sums.values()):
        raise Refused("range")
    if pending is not None and any(revalued):
        raise Refused("range")
    currencies = {book[0] for book in books if book is not None}
    # a leg that revalues is in the books' currency, which it names
    currencies |= {leg[1] for leg, code in zip(legs, revalued) if code is not None}
    if len(currencies) > 1:
        raise Refused("range")
    reporting = currencies.pop() if currencies else None
    if reporting is not None:
        # a leg in the books' currency has none (read_book refused it); every other has one
        if any(book is None and leg[1] != reporting for leg, book in zip(legs, books)):
            raise Refused("range")
        if sum(book[1] for book in books if book is not None):
            raise Refused("range")
    values = tuple(None if book is None else book[:2] for book in books)
    return {
        "id": data["id"],
        "key": data.get("key", data["id"]),
        "effective": data["effective"],
        "recorded": data.get("recorded"),
        "follows": follows,
        "pending": pending,
        "content": (
            data["effective"],
            data.get("description", ""),
            tuple(sorted(data.get("metadata", {}).items())),
            follows,
            pending,
            tuple((account, currency, value) for account, currency, value, _ in legs),
            tuple(marks),
            values,
            tuple(revalued),
            tuple(notes),
            # as text: the published digits are part of the record
            tuple(json.dumps(rate) for rate in rates),
        ),
        "legs": legs,
        "marks": marks,
        "books": books,
        "revalued": revalued,
        "book": reporting,
        "notes": notes,
        "rates": rates,
    }


def property_of(chart: dict, account: str, name: str):
    """What the longest prefix of whole segments that has the property gives."""
    parts = account.split(":")
    for length in range(len(parts), 0, -1):
        entry = chart.get(":".join(parts[:length]), {})
        if name in entry:
            return entry[name]
    return None


def type_of(chart: dict, account: str):
    return property_of(chart, account, "type")


def read_money(data) -> tuple:
    """The currency and value of Money's JSON."""
    if not isinstance(data, dict) or set(data) - {"amount", "currency"}:
        raise Refused("type")
    text, currency = data.get("amount"), data.get("currency")
    if not isinstance(text, str) or not isinstance(currency, str):
        raise Refused("type")
    assert AMOUNT.fullmatch(text), text
    return currency, Fraction(text)


def check_currency(code):
    if not isinstance(code, str):
        raise Refused("type")
    if code not in EXPONENT:
        raise Refused("range")


def average_cost(of, sold, rounding="halfExpand") -> dict:
    """What `sold` of a quantity carried at a book value cost: book times sold over the quantity."""
    if not isinstance(of, dict) or set(of) - {"quantity", "book"}:
        raise Refused("type")
    held, quantity = read_money(of.get("quantity"))
    reporting, book = read_money(of.get("book"))
    currency, part = read_money(sold)
    if not isinstance(rounding, str):
        raise Refused("type")
    if book * quantity < 0:
        raise Refused("range")
    if currency != held:
        raise Refused("type")  # a CurrencyMismatchError, which is a TypeError
    if quantity == 0:
        raise Refused("range")
    if part <= 0 or part > abs(quantity):
        raise Refused("range")
    scale = max(EXPONENT[reporting], decimals(of["book"]["amount"]))
    exact = abs(book) * part / abs(quantity) * 10**scale
    # as everywhere in ducat, an unknown mode is met only when there is something to round
    if rounding not in (*MODES, "unnecessary") and exact.denominator != 1:
        raise Refused("range")
    units = round_units(exact, rounding)
    return money(Fraction(units, 10**scale), reporting, scale)


def chart_of(chart) -> dict:
    merged = {name: {"type": kind} for name, kind in DEFAULT_CHART.items()}
    for name, entry in (chart or {}).items():
        if not valid_account(name):
            raise Refused("range")
        if not isinstance(entry, dict) or set(entry) - {"type", "floor", "outputs"} or not entry:
            raise Refused("type")
        read = dict(merged.get(name, {}))
        if "type" in entry:
            if not isinstance(entry["type"], str):
                raise Refused("type")
            if entry["type"] not in DEFAULT_CHART.values():
                raise Refused("range")
            read["type"] = entry["type"]
        if "floor" in entry:
            if not isinstance(entry["floor"], list):
                raise Refused("type")
            amounts = [read_money(item) for item in entry["floor"]]
            floor = dict(amounts)
            if len(floor) != len(amounts):
                raise Refused("range")
            read["floor"] = floor
        if "outputs" in entry:
            if not isinstance(entry["outputs"], bool):
                raise Refused("type")
            read["outputs"] = entry["outputs"]
        merged[name] = read
    return merged


def sign_of(chart: dict, account: str) -> int:
    """1 for a debit-normal account, -1 for a credit-normal one."""
    return 1 if type_of(chart, account) in DEBIT_NORMAL else -1


def lowers(sign: int, value: Fraction) -> bool:
    """Whether a leg is against the normal side."""
    return sign * value < 0


def floor_changes(chart: dict, given: dict) -> dict:
    """For each account with a floor and currency that a transaction lowers: by how much, as a
    negative figure in the account's normal sign. Only a plain transaction and a hold are asked."""
    if given["follows"] is not None:
        return {}
    changes = {}
    for (account, currency, value, _), code in zip(given["legs"], given["revalued"]):
        if code is not None:
            continue
        if property_of(chart, account, "floor") is None or type_of(chart, account) is None:
            continue
        sign = sign_of(chart, account)
        # a hold counts its lowering legs alone
        if given["pending"] is not None and not lowers(sign, value):
            continue
        changes[(account, currency)] = changes.get((account, currency), 0) + sign * value
    return {pair: change for pair, change in changes.items() if change < 0}


def read_available(data) -> list:
    if not isinstance(data, list):
        raise Refused("type")
    entries = []
    for item in data:
        if not isinstance(item, dict) or set(item) - {"account", "amount"}:
            raise Refused("type")
        account = item.get("account")
        if not isinstance(account, str):
            raise Refused("type")
        if not valid_account(account):
            raise Refused("range")
        entries.append((account, *read_money(item.get("amount"))))
    return entries


def read_output(data) -> dict:
    """An output as a journal or a store gives it."""
    if not isinstance(data, dict) or set(data) - {"id", "account", "amount", "book", "metadata", "effective"}:
        raise Refused("type")
    name, account, effective = data.get("id"), data.get("account"), data.get("effective")
    if not isinstance(name, str) or not isinstance(account, str) or not isinstance(effective, str):
        raise Refused("type")
    currency, value = read_money(data.get("amount"))
    metadata = read_metadata(data.get("metadata", {}))
    if name == "" or not valid_account(account) or value == 0:
        raise Refused("range")
    check_date(effective)
    scale = max(EXPONENT[currency], decimals(data["amount"]["amount"]))
    book = read_book(data["book"], currency, value) if "book" in data else None
    return {
        "book": book,
        "id": name,
        "account": account,
        "currency": currency,
        "value": value,
        "scale": scale,
        "metadata": metadata,
        "effective": effective,
        "spentBy": None,
        "lockedBy": None,
    }


def read_found_outputs(data) -> list:
    if not isinstance(data, list):
        raise Refused("type")
    read = []
    for item in data:
        if not isinstance(item, dict) or set(item) - {"output", "spentBy", "lockedBy"}:
            raise Refused("type")
        record = read_output(item.get("output"))
        for name in ("spentBy", "lockedBy"):
            if name in item:
                if not isinstance(item[name], str):
                    raise Refused("type")
                if item[name] == "":
                    raise Refused("range")
                record[name] = item[name]
        read.append(record)
    return read


def output_json(record: dict) -> dict:
    out = {
        "id": record["id"],
        "account": record["account"],
        "amount": money(record["value"], record["currency"], record["scale"]),
    }
    if record["book"] is not None:
        currency, value, scale = record["book"]
        out["book"] = money(value, currency, scale)
    if record["metadata"]:
        out["metadata"] = dict(record["metadata"])
    out["effective"] = record["effective"]
    return out


def spends(transaction: dict):
    """The legs that spend, each with what it names."""
    for leg, mark in zip(transaction["legs"], transaction["marks"]):
        if mark is not None and mark[0] == "spends":
            yield leg, mark


HELD = ("byKey", "byId", "target", "targetFollowedBy")
FOUND = (*HELD, "lastRecorded", "carried", "supports", "available", "outputs", "book")


def check_answer(given: dict, found: dict) -> None:
    """Refuses what a store found if it is not what was asked for, or contradicts itself."""
    stored = {name: value for name, value in found.items() if name in HELD}
    last = found.get("lastRecorded")
    if "lastRecorded" in found:
        check_instant(last)
    # each is a stored transaction, so it has a time, and none is after the last
    for other in stored.values():
        if other["recorded"] is None or last is None or other["recorded"] > last:
            raise Refused("range")
    follows = given["follows"]
    if "byKey" in stored and stored["byKey"]["key"] != given["key"]:
        raise Refused("range")
    if "byId" in stored and stored["byId"]["id"] != given["id"]:
        raise Refused("range")
    if "target" in stored and (follows is None or stored["target"]["id"] != follows[1]):
        raise Refused("range")
    if "targetFollowedBy" in stored:
        after = stored["targetFollowedBy"]["follows"]
        if "target" not in stored or follows is None or after is None or after[1] != follows[1]:
            raise Refused("range")

    def whole(other):
        return (other["id"], other["key"], other["recorded"], other["content"])

    for one in stored.values():
        for other in stored.values():
            if (one["id"] == other["id"] or one["key"] == other["key"]) and whole(one) != whole(other):
                raise Refused("range")
        # whatever has the id or the key asked for should have been found by it
        if one["id"] == given["id"] and "byId" not in stored:
            raise Refused("range")
        if one["key"] == given["key"] and "byKey" not in stored:
            raise Refused("range")


def check_supports(given: dict, found: dict, expected: list, chart: dict) -> None:
    """A store that doesn't list a feature is not given what needs it."""
    supports = found.get("supports", [])
    if not isinstance(supports, list) or not all(isinstance(name, str) for name in supports):
        raise Refused("type")
    if set(supports) - FEATURES:
        raise Refused("range")
    noted = [given] + [found[name] for name in HELD if name in found]
    if "residuals" not in supports and (expected or any(entry["notes"] for entry in noted)):
        raise Refused("range")
    if "rates" not in supports and any(entry["rates"] for entry in noted):
        raise Refused("range")
    held = any(
        entry["pending"] is not None or (entry["follows"] is not None and entry["follows"][0] in RESOLVES)
        for entry in noted
    )
    if "pending" not in supports and held:
        raise Refused("range")
    if "floors" not in supports and any("floor" in entry for entry in chart.values()):
        raise Refused("range")
    books = any(entry["book"] is not None for entry in noted) or any(
        record["book"] is not None for record in found.get("outputs", [])
    )
    if "book" not in supports and (books or "book" in found):
        raise Refused("range")
    if "revalues" not in supports and any(any(entry["revalued"]) for entry in noted):
        raise Refused("range")
    marked = any(mark is not None for entry in noted for mark in entry["marks"])
    if "outputs" not in supports and (marked or any(entry.get("outputs") for entry in chart.values())):
        raise Refused("range")


def check_follows(given: dict, found: dict) -> None:
    kind = given["follows"][0]
    target = found.get("target")
    if target is None or "targetFollowedBy" in found or given["effective"] < target["effective"]:
        raise Refused("follows")
    resolved = target["follows"] is not None and target["follows"][0] in ("voids", "expires")
    negated = lambda entry, sign: [None if b is None else (b[0], sign * b[1]) for b in entry["books"]]
    if kind == "reverses":
        swapped = [
            None
            if mark is None
            else ("spends", f"{target['id']}:{index}", mark[2])
            if mark[0] == "output"
            else ("output", None, mark[2])
            for index, mark in enumerate(target["marks"])
        ]
        if (
            target["pending"] is not None
            or resolved
            or [(a, c, v) for a, c, v, _ in given["legs"]]
            != [(a, c, -v) for a, c, v, _ in target["legs"]]
            or given["notes"] != [(o, a, c, -v) for o, a, c, v in target["notes"]]
            or given["marks"] != swapped
            or negated(given, 1) != negated(target, -1)
            or given["revalued"] != target["revalued"]
        ):
            raise Refused("follows")
        return
    if target["pending"] is None:
        raise Refused("follows")
    expires = target["pending"][0]
    if kind == "captures":
        if any(given["revalued"]):
            raise Refused("follows")
        if any(mark is not None for mark in target["marks"]):
            exact = lambda entry: [
                (a, c, v, mark, book)
                for (a, c, v, _), mark, book in zip(entry["legs"], entry["marks"], negated(entry, 1))
            ]
            if exact(given) != exact(target):
                raise Refused("follows")
        held, taken = {}, {}
        for groups, legs in ((held, target["legs"]), (taken, given["legs"])):
            for account, currency, value, _ in legs:
                group = (account, currency, value > 0)
                groups[group] = groups.get(group, 0) + abs(value)
        if any(group not in held or total > held[group] for group, total in taken.items()):
            raise Refused("follows")
        if expires is not None and given["recorded"] >= expires:
            raise Refused("follows")
    if kind == "expires" and (expires is None or given["recorded"] < expires):
        raise Refused("follows")


def decide(
    given: dict, found: dict, types: dict, expected: list, replay: bool = False, reporting=None
) -> str:
    """What a commit of a checked transaction does, given what was found for it and the carried
    amounts that are expected."""
    check_answer(given, found)
    carried = {entry[:3]: entry[3] for entry in found.get("carried", [])}
    if set(carried) != {entry[:3] for entry in expected}:
        raise Refused("range")
    standing = found.get("available", [])
    pairs = [(account, currency) for account, currency, _ in standing]
    legs = {(account, currency) for account, currency, _, _ in given["legs"]}
    changes = floor_changes(types, given)
    if len(set(pairs)) != len(pairs) or set(pairs) - legs or set(changes) - set(pairs):
        raise Refused("range")
    records = found.get("outputs", [])
    loaded = [record["id"] for record in records]
    if len(set(loaded)) != len(loaded) or set(loaded) - {mark[1] for _, mark in spends(given)}:
        raise Refused("range")
    by_id, by_key = found.get("byId"), found.get("byKey")
    if by_id is not None and by_id["key"] != given["key"]:
        raise Refused("id")
    if by_key is not None:
        if by_key["content"] != given["content"]:
            raise Refused("key")
        return "duplicate"
    if given["recorded"] is None:
        raise Refused("range")
    if "lastRecorded" in found and given["recorded"] < found["lastRecorded"]:
        raise Refused("recorded")
    named = [leg[0] for leg in given["legs"]]
    for entry in given["notes"] + expected:
        named += entry[:2]
    if any(type_of(types, name) is None for name in named):
        raise Refused("account")
    for (account, _, value, _), mark in zip(given["legs"], given["marks"]):
        if bool(property_of(types, account, "outputs")) != (mark is not None):
            raise Refused("account")
        if mark is not None and mark[0] == "output" and lowers(sign_of(types, account), value):
            raise Refused("account")
    for (account, _, _, _), code in zip(given["legs"], given["revalued"]):
        if code is not None and type_of(types, account) not in ("asset", "liability"):
            raise Refused("account")
    for on, account, _, _ in given["notes"]:
        if property_of(types, on, "outputs") or property_of(types, account, "outputs"):
            raise Refused("account")
    if given["book"] is not None and given["book"] != reporting:
        raise Refused("book")
    if given["follows"] is not None:
        check_follows(given, found)
    stands = {record["id"]: record for record in records}
    for (account, currency, value, _), mark, book in (
        (leg, mark, book)
        for leg, mark, book in zip(given["legs"], given["marks"], given["books"])
        if mark is not None and mark[0] == "spends"
    ):
        record = stands.get(mark[1])
        if record is None or record["spentBy"] is not None:
            raise Refused("output")
        own = given["follows"] is not None and given["follows"] == ("captures", record["lockedBy"])
        if record["lockedBy"] is not None and not own:
            raise Refused("output")
        if (account, currency, -value, mark[2]) != (
            record["account"],
            record["currency"],
            record["value"],
            record["metadata"],
        ):
            raise Refused("output")
        stored_book = record["book"]
        if (None if book is None else (book[0], -book[1])) != (
            None if stored_book is None else stored_book[:2]
        ):
            raise Refused("output")
        if given["effective"] < record["effective"]:
            raise Refused("output")
    if any(carried[entry[:3]] != entry[3] for entry in expected):
        raise Refused("carried")
    if not replay:
        available = {(account, currency): value for account, currency, value in standing}
        for (account, currency), change in changes.items():
            floor = property_of(types, account, "floor").get(currency, 0)
            if available[(account, currency)] + change < floor:
                raise Refused("floor")
    return "write"


def check_commit(data: dict, found: dict, chart=None, expect=None) -> str:
    """The check of a commit on the JSON forms."""
    assert not set(found) - set(FOUND)
    types = chart_of(chart)
    given = read_transaction(data)
    expected = read_expect(expect)
    read = {
        name: read_transaction(value) if name in HELD else value for name, value in found.items()
    }
    if "carried" in read:
        read["carried"] = read_sums(read["carried"])
    if "available" in read:
        read["available"] = read_available(read["available"])
    if "outputs" in read:
        read["outputs"] = read_found_outputs(read["outputs"])
    if "book" in read:
        check_currency(read["book"])
    check_supports(given, read, expected, types)
    return decide(given, read, types, expected, reporting=read.get("book"))


def code_units(text: str) -> bytes:
    return text.encode("utf-16-be")


def money(value: Fraction, currency: str, scale: int) -> dict:
    units = value * 10**scale
    assert units.denominator == 1
    digits = str(abs(units.numerator)).rjust(scale + 1, "0")
    if scale:
        digits = f"{digits[:-scale]}.{digits[-scale:]}"
    return {"amount": ("-" if units < 0 else "") + digits, "currency": currency, "scale": scale}


class Journal:
    def __init__(self, chart=None, book=None):
        if book is not None:
            check_currency(book)
        self.book = book
        self.chart = chart_of(chart)
        self.stored = []
        self.by_id = {}
        self.by_key = {}
        self.followed_by = {}
        self.sums = {}
        # by id, in the order stored: what a spend is checked against, and who made it
        self.outputs = {}
        self.made_by = {}

    def carried(self, on, account, currency) -> str:
        if not all(isinstance(value, str) for value in (on, account, currency)):
            raise Refused("type")
        for name in (on, account):
            if not valid_account(name) or self.type_of(name) is None:
                raise Refused("range")
        if currency not in EXPONENT:
            raise Refused("range")
        return exact_text(self.sums.get((on, account, currency), Fraction(0)))

    def carrying(self, account, currency, at=None):
        """The sums of the posted legs of one account in one currency and of their books, plus what
        the legs that revalue the currency add to the books; None if a leg in it has no book. With
        `at`, of what the bounds include."""
        if self.book is None:
            raise Refused("range")
        if not isinstance(account, str) or not isinstance(currency, str):
            raise Refused("type")
        if not valid_account(account) or self.type_of(account) is None:
            raise Refused("range")
        if currency not in EXPONENT or currency == self.book:
            raise Refused("range")
        quantity, carried, known = Fraction(0), Fraction(0), True
        scale, fine = EXPONENT[currency], EXPONENT[self.book]
        for entry in self.within(at or {}):
            if entry["pending"] is not None:
                continue
            for (name, code, value, places), book, of in zip(entry["legs"], entry["books"], entry["revalued"]):
                if (name, of) == (account, currency):
                    carried, fine = carried + value, max(fine, places)
                    continue
                if of is not None or (name, code) != (account, currency):
                    continue
                quantity, scale = quantity + value, max(scale, places)
                if book is None:
                    known = False
                else:
                    carried, fine = carried + book[1], max(fine, book[2])
        if not known:
            return None
        return {"quantity": money(quantity, currency, scale), "book": money(carried, self.book, fine)}

    def type_of(self, account: str):
        return type_of(self.chart, account)

    def post(self, data: dict, expect=None, replay=False) -> tuple:
        """The outcome and the id of the transaction returned."""
        given = read_transaction(data)
        expected = read_expect(expect)
        target = None if given["follows"] is None else given["follows"][1]
        found = {
            "byKey": self.by_key.get(given["key"]),
            "byId": self.by_id.get(given["id"]),
            "target": self.by_id.get(target),
            "targetFollowedBy": self.followed_by.get(target),
            "lastRecorded": self.stored[-1]["recorded"] if self.stored else None,
        }
        found = {name: value for name, value in found.items() if value is not None}
        found["carried"] = [
            (*entry[:3], self.sums.get(entry[:3], Fraction(0))) for entry in expected
        ]
        found["available"] = [
            (*pair, self.standing(*pair)) for pair in floor_changes(self.chart, given)
        ]
        found["outputs"] = [
            self.outputs[mark[1]] for _, mark in spends(given) if mark[1] in self.outputs
        ]
        if decide(given, found, self.chart, expected, replay, self.book) == "duplicate":
            return "duplicate", found["byKey"]["id"]
        self.stored.append(given)
        if target is not None and given["follows"][0] in RESOLVES:
            for _, mark in spends(found["target"]):
                self.outputs[mark[1]]["lockedBy"] = None
        for _, mark in spends(given):
            held = "spentBy" if given["pending"] is None else "lockedBy"
            self.outputs[mark[1]][held] = given["id"]
        if given["pending"] is None:
            for index, ((account, currency, value, scale), mark, book) in enumerate(
                zip(given["legs"], given["marks"], given["books"])
            ):
                if mark is not None and mark[0] == "output":
                    name = f"{given['id']}:{index}"
                    self.outputs[name] = {
                        "id": name,
                        "account": account,
                        "currency": currency,
                        "value": value,
                        "scale": scale,
                        "book": book,
                        "metadata": mark[2],
                        "effective": given["effective"],
                        "spentBy": None,
                        "lockedBy": None,
                    }
                    self.made_by[name] = given
        for note in given["notes"]:
            self.sums[note[:3]] = self.sums.get(note[:3], Fraction(0)) + note[3]
        self.by_id[given["id"]] = given
        self.by_key[given["key"]] = given
        if target is not None:
            self.followed_by[target] = given
        return "stored", given["id"]

    def unspent(self, account: str, currency: str | None = None) -> list:
        if not valid_account(account) or self.type_of(account) is None:
            raise Refused("range")
        if currency is not None and currency not in EXPONENT:
            raise Refused("range")
        return [
            output_json(record)
            for record in self.outputs.values()
            if record["spentBy"] is None
            and record["lockedBy"] is None
            and (record["account"] == account or record["account"].startswith(account + ":"))
            and (currency is None or record["currency"] == currency)
        ]

    def provenance(self, name: str) -> list:
        """Breadth first from an output to what it came from, each output once."""
        if name not in self.outputs:
            raise Refused("range")
        queue, seen, steps = [name], {name}, []
        for current in queue:  # grows as it is walked
            record, made = self.outputs[current], self.made_by[current]
            inputs = [mark[1] for leg, mark in spends(made) if leg[1] == record["currency"]]
            steps.append(
                {"output": output_json(record), "transaction": made["id"], "inputs": inputs}
            )
            for one in inputs:
                if one not in seen:
                    seen.add(one)
                    queue.append(one)
        return steps

    def standing(self, account: str, currency: str) -> Fraction:
        """What is available in one account, by its exact name, in its normal sign."""
        sign = sign_of(self.chart, account)
        total = sum((v for a, c, v, _ in self.legs({}, False) if (a, c) == (account, currency)), Fraction(0))
        for hold in self.open_holds({}):
            for a, c, v, _ in hold["legs"]:
                if (a, c) == (account, currency) and lowers(sign, v):
                    total += v
        return sign * total

    def within(self, at: dict) -> list:
        if set(at) - {"effective", "recorded"}:
            raise Refused("type")
        if "effective" in at:
            check_date(at["effective"])
        if "recorded" in at:
            check_instant(at["recorded"])
        return [
            transaction
            for transaction in self.stored
            if ("effective" not in at or transaction["effective"] <= at["effective"])
            and ("recorded" not in at or transaction["recorded"] <= at["recorded"])
        ]

    def legs(self, at: dict, revaluing=True):
        """The posted legs: a hold's are not among them. Without `revaluing`, those that move money."""
        for transaction in self.within(at):
            if transaction["pending"] is None:
                for one, code in zip(transaction["legs"], transaction["revalued"]):
                    if revaluing or code is None:
                        yield one

    def open_holds(self, at: dict) -> list:
        included = self.within(at)
        resolved = {
            entry["follows"][1]
            for entry in included
            if entry["follows"] is not None and entry["follows"][0] in RESOLVES
        }
        return [
            entry for entry in included if entry["pending"] is not None and entry["id"] not in resolved
        ]

    def holds(self, at: dict) -> list:
        return [entry["id"] for entry in self.open_holds(at)]

    def available(self, account: str) -> list:
        return self.balance(account, {}, self.lowering(account), False)

    def lowering(self, account: str) -> list:
        """The legs of open holds that lower the account asked for, itself or under it."""
        if not valid_account(account) or self.type_of(account) is None:
            raise Refused("range")
        sign = sign_of(self.chart, account)
        return [
            leg
            for hold in self.open_holds({})
            for leg in hold["legs"]
            if (leg[0] == account or leg[0].startswith(account + ":")) and lowers(sign, leg[2])
        ]

    def balance(self, account: str, at: dict, more=(), revaluing=True) -> list:
        if not valid_account(account):
            raise Refused("range")
        kind = self.type_of(account)
        if kind is None:
            raise Refused("range")
        legs = [*self.legs(at, revaluing), *more]
        sums = {}
        for name, currency, value, scale in legs:
            if name == account or name.startswith(account + ":"):
                total, largest = sums.get(currency, (0, 0))
                sums[currency] = (total + value, max(largest, scale))
        sign = 1 if kind in DEBIT_NORMAL else -1
        return [money(sign * total, currency, scale) for currency, (total, scale) in sums.items()]

    def trial_balance(self, at: dict) -> dict:
        sums, scales = {}, {}
        for name, currency, value, scale in self.legs(at):
            total, largest = sums.get((name, currency), (0, 0))
            sums[(name, currency)] = (total + value, max(largest, scale))
            scales[currency] = max(scales.get(currency, 0), scale)
        rows = []
        totals = {currency: [Fraction(0), Fraction(0)] for currency in scales}
        for name, currency in sorted(sums, key=lambda key: (code_units(key[0]), code_units(key[1]))):
            total, scale = sums[(name, currency)]
            debit, credit = max(total, 0), max(-total, 0)
            totals[currency][0] += debit
            totals[currency][1] += credit
            rows.append(
                {
                    "account": name,
                    "currency": currency,
                    "debit": money(Fraction(debit), currency, scale),
                    "credit": money(Fraction(credit), currency, scale),
                }
            )
        result = []
        for currency in sorted(totals, key=code_units):
            debit, credit = totals[currency]
            assert debit == credit
            result.append(
                {
                    "currency": currency,
                    "debit": money(debit, currency, scales[currency]),
                    "credit": money(credit, currency, scales[currency]),
                }
            )
        return {"rows": rows, "totals": result}


def attempt(function, *arguments):
    try:
        return function(*arguments)
    except Refused as refused:
        return {"error": refused.kind}


def row(
    description, posts, balances=(), trials=({},), chart=None, expects=None, carried=None,
    history=None, available=None, holds=None, unspent=None, provenance=None, book=None,
    carrying=None,
):
    """Runs the posts and then the queries on the model, and returns the vector's row. `expects`
    holds, by the position of a post, what it expects; `carried` the pairs to ask for."""
    journal = Journal(chart, book)
    for data in history or []:
        journal.post(data, replay=True)
    outcomes, returned, steps = [], [], []
    for index, data in enumerate(posts):
        outcome = attempt(journal.post, data, (expects or {}).get(index))
        refused = isinstance(outcome, dict)
        outcomes.append(outcome["error"] if refused else outcome[0])
        returned.append(None if refused else outcome[1])
        if available is not None or holds is not None or unspent is not None:
            step = {
                "available": [attempt(journal.available, account) for account in available or []],
                "holds": [attempt(journal.holds, at) for at in holds or []],
            }
            if unspent is not None:
                step["unspent"] = [attempt(journal.unspent, *query) for query in unspent]
            steps.append(step)
    out = {"description": description}
    if chart is not None:
        out["chart"] = chart
    if book is not None:
        out["book"] = book
    queries = [{"account": account, **at} for account, at in balances]
    if history is not None:
        out["history"] = list(history)
    out.update(
        post=list(posts),
        outcomes=outcomes,
        returned=returned,
        keys=[transaction["key"] for transaction in journal.stored],
        stored=[transaction["id"] for transaction in journal.stored],
        lastRecorded=journal.stored[-1]["recorded"] if journal.stored else None,
        balanceQueries=queries,
        balances=[attempt(journal.balance, account, at) for account, at in balances],
        trialQueries=[dict(at) for at in trials],
        trialBalances=[attempt(journal.trial_balance, at) for at in trials],
    )
    if expects is not None:
        out["expects"] = [expects.get(index) for index in range(len(posts))]
    if steps:
        out["availableQueries"] = list(available or [])
        out["holdsQueries"] = [dict(at) for at in holds or []]
        if unspent is not None:
            out["unspentQueries"] = [
                {"account": query[0], **({"currency": query[1]} if len(query) > 1 else {})}
                for query in unspent
            ]
        out["steps"] = steps
    if provenance is not None:
        out["provenanceQueries"] = list(provenance)
        out["provenance"] = [attempt(journal.provenance, name) for name in provenance]
    if carrying is not None:
        out["carryingQueries"] = [
            {"account": query[0], "currency": query[1], **({"at": query[2]} if len(query) > 2 else {})}
            for query in carrying
        ]
        out["carrying"] = [attempt(journal.carrying, *query) for query in carrying]
    if carried is not None:
        out["carriedQueries"] = [
            {"on": on, "account": account, "currency": currency} for on, account, currency in carried
        ]
        out["carried"] = [attempt(journal.carried, *query) for query in carried]
    return out


def leg(account, amount, currency="EUR"):
    return {"account": account, "amount": {"amount": amount, "currency": currency}}


def tx(identifier, legs, effective="2026-03-01", recorded="2026-03-01T09:00:00.000Z", **more):
    data = {"version": 1, "id": identifier, "effective": effective}
    if recorded is not None:
        data["recorded"] = recorded
    data.update(more)
    data["legs"] = legs
    return data


def move(identifier, debit, credit, amount="100.00", currency="EUR", **more):
    return tx(identifier, [leg(debit, amount, currency), leg(credit, "-" + amount, currency)], **more)


def rule_rows() -> list:
    sale = move("sale-1", "assets:receivable", "income:sales")
    pay = move("pay-1", "assets:bank:eur", "assets:receivable", effective="2026-03-02")
    nine = "2026-03-01T09:00:00.000Z"
    later = "2026-03-01T10:00:00.000Z"
    earlier = "2026-03-01T08:59:59.999Z"
    everywhere = [
        (name, {})
        for name in ["assets", "assets:bank", "assets:bank:eur", "assets:receivable", "income", "income:sales"]
    ]
    rows = [
        row("an empty journal", [], [("assets", {}), ("assets:bank", {}), ("cash", {})]),
        row(
            "a sale and its payment, at both dates",
            [sale, pay],
            everywhere
            + [
                ("assets", {"effective": "2026-03-01"}),
                ("assets:bank", {"effective": "2026-03-01"}),
                ("assets:bank", {"effective": "2026-03-02"}),
                ("assets", {"effective": "2026-02-28"}),
                ("assets", {"recorded": earlier}),
                ("assets", {"recorded": nine}),
                ("assets", {"effective": "2026-03-01", "recorded": nine}),
            ],
            [{}, {"effective": "2026-03-01"}, {"effective": "2026-02-28"}, {"recorded": earlier}],
        ),
        row(
            "a retry writes nothing, whatever its recorded time",
            [
                sale,
                pay | {"recorded": later},
                sale,
                sale | {"recorded": earlier},
                {key: value for key, value in sale.items() if key != "recorded"},
                sale | {"recorded": "2027-01-01T00:00:00.000Z"},
            ],
            [("assets", {})],
        ),
        row(
            "equal values and equal sets are the same content",
            [
                tx("t", [leg("assets:a", "1.5"), leg("income", "-1.5")], metadata={"a": "1", "b": "2"}),
                tx("t", [leg("assets:a", "1.500"), leg("income", "-1.50")], metadata={"b": "2", "a": "1"}),
                move("u", "assets:a", "income", "1.00"),
                move("u", "assets:a", "income", "1.00", description="", metadata={}),
            ],
            [("assets", {})],
        ),
        row(
            "the same id with other content is refused",
            [
                sale,
                sale | {"effective": "2026-03-02"},
                sale | {"description": "x"},
                sale | {"metadata": {"a": "b"}},
                move("sale-1", "assets:receivable", "income:sales", "100.01"),
                move("sale-1", "assets:receivable", "income:sales", "100.00", "USD"),
                move("sale-1", "assets:bank", "income:sales"),
                sale | {"legs": sale["legs"][::-1]},
                sale | {"legs": sale["legs"] * 2},
                sale,
            ],
            [("assets", {})],
        ),
        row(
            "recorded is required and may not go back",
            [
                move("a", "assets", "income", recorded=None),
                move("b", "assets", "income", recorded=nine),
                move("c", "assets", "income", recorded=earlier),
                move("d", "assets", "income", recorded=nine),
                move("e", "assets", "income", recorded=None),
                move("f", "assets", "income", recorded=later, effective="2020-01-01"),
                move("g", "assets", "income", recorded=nine),
            ],
            [("assets", {}), ("assets", {"recorded": nine}), ("assets", {"effective": "2025-01-01"})],
        ),
        row(
            "an account no prefix types refuses the whole transaction",
            [
                move("a", "asset:bank", "income"),
                tx("b", [leg("assets", "2.00"), leg("income", "-1.00"), leg("Income", "-1.00")]),
                move("c", "assets", "income"),
                move("c", "assets", "nowhere"),
                move("d", "assetsx", "income", recorded=earlier),
                move("e", "nowhere", "income", recorded=None),
            ],
            [("assets", {}), ("asset", {}), ("asset:bank", {}), ("Assets", {}), ("assetsx", {})],
        ),
        row(
            "what is no transaction is refused before anything else",
            [
                move("a", "assets", "income"),
                tx("a", [leg("assets", "1.00"), leg("income", "-0.99")]),
                tx("a", [leg("assets", "0.00"), leg("income", "0.00")]),
                move("a", "assets:", "income"),
                move("a", "assets: bank", "income"),
                move("a", "assets:\ufeffbank", "income"),
                move("a", "assets", "income", effective="2026-02-29"),
                move("a", "assets", "income", recorded="2026-03-01T24:00:00.000Z"),
                tx("a", []),
                move("", "assets", "income"),
            ],
            [("assets", {})],
        ),
        row(
            "U+0085 is not white space",
            [move("a", "assets:\u0085bank", "income")],
            [("assets:\u0085bank", {})],
        ),
        row(
            "roll-up is by whole segments",
            [
                move("a", "assets:bank", "equity", "1.00"),
                move("b", "assets:banking", "equity", "2.00"),
                move("c", "assets:bank:eur", "equity", "4.00"),
                move("d", "assets", "equity", "8.00"),
            ],
            [(name, {}) for name in ["assets", "assets:bank", "assets:banking", "assets:ban", "equity"]],
        ),
        row(
            "a balance is in the normal sign of the account asked for",
            [
                move("a", "assets:bank", "liabilities:loan", "50.00"),
                move("b", "expenses:rent", "assets:bank", "20.00"),
                move("c", "assets:bank", "equity:start", "7.00"),
            ],
            [(name, {}) for name in ["assets", "liabilities", "expenses", "equity", "income"]],
        ),
        row(
            "an income account under assets is summed signed, then signed by the type asked for",
            [
                move("a", "assets:bank", "assets:fees", "3.00"),
                move("b", "assets:fees:card", "equity", "1.00"),
            ],
            [(name, {}) for name in ["assets", "assets:bank", "assets:fees", "assets:fees:card"]],
            chart={"assets:fees": {"type": "income"}},
        ),
        row(
            "a chart entry adds a prefix or replaces one of the same name only",
            [
                move("a", "bank:eur", "income:sales", "5.00"),
                move("b", "assets:tax", "expenses", "2.00"),
                move("c", "expenses:refund", "bank", "1.00"),
            ],
            [(name, {}) for name in ["bank", "bank:eur", "assets", "assets:tax", "expenses", "expenses:refund"]],
            chart={
                "bank": {"type": "asset"},
                "expenses": {"type": "liability"},
                "expenses:refund": {"type": "expense"},
                "assets:tax": {"type": "liability"},
            },
        ),
        row(
            "a prefix typed below does not type its parent",
            [move("a", "x:y", "income"), move("b", "x", "income"), move("c", "x:z", "income")],
            [("x", {}), ("x:y", {}), ("x:y:z", {})],
            chart={"x:y": {"type": "asset"}},
        ),
        row(
            "currencies keep the order they first appear in, and a zero total stays",
            [
                move("a", "assets:a", "income", "1", "JPY", effective="2026-03-05"),
                move("b", "assets:b", "income", "2.00", "USD"),
                move("c", "assets:a", "income", "3.00", "EUR"),
                move("d", "income", "assets:a", "3.00", "EUR"),
            ],
            [("assets", {}), ("assets", {"effective": "2026-03-01"}), ("assets:a", {}), ("assets:b", {})],
            [{}, {"effective": "2026-03-01"}],
        ),
        row(
            "a sum has the largest scale among the legs it adds",
            [
                move("a", "assets:fine", "income", "1.005"),
                move("b", "assets:coarse", "income", "1.00"),
                tx("c", [leg("assets:three", "0.5000"), leg("assets:coarse", "-0.5"), leg("income", "0"+".50"), leg("income", "-0.50")]),
            ],
            [(name, {}) for name in ["assets", "assets:coarse", "assets:fine", "assets:three", "income"]],
        ),
        row(
            "amounts beyond 2^53 minor units stay exact",
            [move("a", "assets", "income", "90071992547409.91"), move("b", "assets", "income", "0.02")],
            [("assets", {}), ("income", {})],
        ),
        row(
            "names that JavaScript objects already have",
            [
                move("__proto__", "assets:__proto__", "income:constructor"),
                move("constructor", "assets:toString", "equity:hasOwnProperty"),
                move("toString", "__proto__:constructor", "income"),
                move("__proto__", "assets:__proto__", "income:constructor"),
                move("valueOf", "constructor", "income"),
            ],
            [
                (name, {})
                for name in ["assets:__proto__", "assets:toString", "__proto__", "income:constructor", "constructor"]
            ],
            chart={"__proto__": {"type": "asset"}},
        ),
        row(
            "accounts and rows sort by UTF-16 code units",
            [
                move("a", "assets:b", "assets:B"),
                move("b", "assets:a-c", "assets:a:b"),
                move("c", "assets:\uff21", "assets:\U0001f600"),
                move("d", "assets:ä", "assets:z"),
                move("e", "assets:z", "assets:b", "1.00", "USD"),
                move("f", "assets", "assets:b", "1", "JPY"),
            ],
            [("assets", {})],
        ),
        row(
            "a date or time in another form is refused",
            [sale],
            [
                ("assets", at)
                for at in [
                    {"effective": "2026-3-01"},
                    {"effective": "2026-02-29"},
                    {"effective": "2026-03-01T00:00:00.000Z"},
                    {"effective": 20260301},
                    {"effective": None},
                    {"recorded": "2026-03-01"},
                    {"recorded": "2026-03-01T09:00:00Z"},
                    {"recorded": "2026-03-01T09:00:00.000+00:00"},
                    {"recorded": 0},
                ]
            ],
            [{"effective": "yesterday"}, {"recorded": False}, {"asOf": "2026-03-01"}],
        ),
        row(
            "the account is checked before the bounds",
            [sale],
            [
                ("cash", {"asOf": "2026-03-01"}),
                ("cash", {"effective": 20260301}),
                ("assets:", {"recorded": 0}),
                ("assets", {"asOf": "2026-03-01"}),
            ],
        ),
        row("an account name that isn't one has no balance", [sale], [("", {}), ("assets:", {}), (" assets", {})]),
    ]
    return rows


def random_row(rng: random.Random, number: int) -> dict:
    accounts = [
        "assets", "assets:bank", "assets:bank:eur", "assets:banking", "assets:fees", "assets:fees:card",
        "liabilities:tax", "equity", "income:sales", "income:sales:eu", "expenses:rent", "shop:till",
        "other", "Assets",
    ]
    chart = None
    if number % 3 == 0:
        chart = {"shop": {"type": "asset"}, "assets:fees": {"type": "income"}}
    elif number % 3 == 1:
        chart = {"assets:bank": {"type": "liability"}, "other": {"type": "equity"}}
    # mostly accounts the chart types, so that most posts are stored
    typed = [name for name in accounts if Journal(chart).type_of(name) is not None]
    dates = ["2026-02-28", "2026-03-01", "2026-03-02", "2026-04-01", "2025-12-31"]
    clock = datetime.datetime(2026, 3, 1, 9)

    def stamp(moment):
        return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{moment.microsecond // 1000:03d}Z"

    def amount(currency):
        scale = EXPONENT[currency] + rng.choice([0, 0, 0, 1])
        units = rng.choice([1, 5, 100, 2500, rng.randrange(1, 10**6), 10**17 + rng.randrange(100)])
        return Fraction(units, 10**scale), scale

    posts, moments = [], []
    for index in range(rng.randrange(4, 14)):
        kind = rng.random()
        if posts and kind < 0.15:  # a retry, perhaps at another time or none
            data = dict(rng.choice(posts))
            choice = rng.randrange(3)
            if choice == 0:
                data.pop("recorded", None)
            elif choice == 1:
                data["recorded"] = stamp(clock - datetime.timedelta(days=1))
            posts.append(data)
            continue
        if posts and kind < 0.22:  # the same id with something else
            data = dict(rng.choice(posts))
            data["effective"] = rng.choice([date for date in dates if date != data["effective"]])
            posts.append(data)
            continue
        legs = []
        for currency in rng.sample(["EUR", "USD", "JPY", "KWD"], rng.choice([1, 1, 1, 2])):
            parts = [amount(currency) for _ in range(rng.choice([1, 1, 2, 3]))]
            pool = typed if rng.random() < 0.9 else accounts
            for value, scale in parts:
                sign = rng.choice([1, -1])
                legs.append((rng.choice(pool), currency, sign * value, scale))
            rest = -sum(leg_value for _, code, leg_value, _ in legs if code == currency)
            if rest:
                scale = max(scale for _, code, _, scale in legs if code == currency)
                legs.append((rng.choice(pool), currency, rest, scale))
        clock += datetime.timedelta(milliseconds=rng.choice([0, 1, 1000, 3_600_000]))
        moment = stamp(clock)
        fault = rng.random()
        if fault < 0.06 and moments:
            moment = stamp(clock - datetime.timedelta(hours=2))
        elif fault < 0.09:
            moment = None
        data = tx(
            f"t{index}",
            [leg(account, money(value, currency, scale)["amount"], currency) for account, currency, value, scale in legs],
            effective=rng.choice(dates),
            recorded=moment,
        )
        if fault > 0.94:  # unbalanced by one in the finest place
            first = data["legs"][0]["amount"]
            places = len(first["amount"].partition(".")[2])
            changed = Fraction(first["amount"]) + Fraction(1, 10**places)
            first["amount"] = money(changed, first["currency"], places)["amount"]
        posts.append(data)
        if moment is not None:
            moments.append(moment)

    def bounds():
        at = {}
        if rng.random() < 0.5:
            at["effective"] = rng.choice(dates)
        if rng.random() < 0.4 and moments:
            at["recorded"] = rng.choice(moments)
        return at

    queried = sorted({item["account"] for data in posts for item in data["legs"]} | {"assets"})
    balances = [(rng.choice(queried), bounds()) for _ in range(6)]
    balances.append(("assets", {}))
    return row(f"random sequence {number}", posts, balances, [{}, bounds(), bounds()], chart)


def undo(identifier, of: dict, **more):
    """The reversal of a transaction in JSON form: its legs and notes negated, in order."""
    legs = []
    for index, item in enumerate(of["legs"]):
        text = item["amount"]["amount"]
        negated = text[1:] if text.startswith("-") else "-" + text
        back = leg(item["account"], negated, item["amount"]["currency"])
        if "book" in item:
            back["book"] = item["book"] | {"amount": negate_text(item["book"]["amount"])}
        if "output" in item:
            back["spends"] = {"id": f"{of['id']}:{index}", **item["output"]}
        if "spends" in item:
            back["output"] = {k: v for k, v in item["spends"].items() if k != "id"}
        if "revalues" in item:
            back["revalues"] = item["revalues"]
        legs.append(back)
    more.setdefault("effective", of["effective"])
    more.setdefault("follows", {"kind": "reverses", "id": of["id"]})
    if "residuals" in of:
        more.setdefault("residuals", [negated_note(item) for item in of["residuals"]])
    return tx(identifier, legs, **more)


def negated_note(item: dict) -> dict:
    currency, value = read_exact(item["amount"])
    return note(item["on"], item["account"], exact_text(-value), currency)


def without(data: dict, name: str) -> dict:
    return {field: value for field, value in data.items() if field != name}


def key_rows() -> list:
    nine = "2026-03-01T09:00:00.000Z"
    later = "2026-03-01T10:00:00.000Z"
    earlier = "2026-03-01T08:59:59.999Z"
    seven = move("inv-7", "assets:bank", "income:sales", key="order-7")
    sale = move("sale-1", "assets:receivable", "income:sales")
    pay = move("pay-1", "assets:bank", "assets:receivable", effective="2026-03-02")
    back = undo("rev-1", pay, effective="2026-03-03")
    again = undo("rev-2", back)
    everywhere = [
        (name, at)
        for name in ["assets", "assets:bank", "assets:receivable"]
        for at in [{}, {"effective": "2026-03-02"}]
    ]
    split = tx("split", [leg("assets:a", "1.005"), leg("assets:b", "1.00"), leg("income", "-2.005")])
    return [
        row(
            "a retry under a new id with the same key writes nothing",
            [seven, seven | {"id": "inv-8", "recorded": later}, seven | {"id": "inv-9", "recorded": earlier}],
            [("assets", {})],
        ),
        row(
            "an id may equal another transaction's key",
            [seven, move("order-7", "assets:bank", "income:sales", key="inv-7"), move("x", "assets", "income", key="order-7")],
            [("assets", {})],
        ),
        row(
            "the same id with another key is refused, before the content is looked at",
            [
                seven,
                seven | {"key": "order-8"},
                without(seven, "key"),
                seven | {"key": "order-8", "effective": "2026-03-02"},
                sale,
                sale | {"key": "order-7"},
                sale | {"key": "new"},
            ],
        ),
        row(
            "the same key with other content is refused",
            [seven, seven | {"effective": "2026-03-02"}, move("inv-8", "assets:bank", "income:sales", "100.01", key="order-7")],
        ),
        row(
            "a key equal to the id is the same as none",
            [sale, sale | {"key": "sale-1"}, move("b", "assets", "income", key="b"), move("b", "assets", "income")],
        ),
        row(
            "a key is a string that is not empty",
            [sale | {"key": ""}, sale | {"key": 7}, sale | {"key": None}],
        ),
        row(
            "a reversal undoes, a retry of it writes nothing, and it can be reversed once",
            [
                sale,
                pay,
                back,
                back,
                again,
                again,
                undo("rev-3", back, effective="2026-03-04"),
                undo("rev-4", pay, effective="2026-03-04"),
                undo("rev-5", again),
            ],
            everywhere,
            [{}, {"effective": "2026-03-02"}],
        ),
        row(
            "a reversal on the same date removes the pair from every balance by effective date",
            [sale, pay, undo("rev-1", pay)],
            everywhere,
            [{"effective": "2026-03-01"}, {"effective": "2026-03-02"}],
        ),
        row(
            "a reversal needs its target",
            [back, pay | {"id": "other"}, back, sale, pay, back],
        ),
        row(
            "a reversal is not dated before its target",
            [pay, undo("rev-1", pay, effective="2026-03-01"), undo("rev-1", pay)],
        ),
        row(
            "a reversal has the target's legs negated, in order",
            [
                pay,
                undo("a", pay) | {"legs": pay["legs"]},
                undo("b", pay) | {"legs": undo("b", pay)["legs"][::-1]},
                undo("c", pay) | {"legs": undo("c", pay)["legs"] * 2},
                # each differs from the reversal in one thing: the value, the currency, an account
                undo("d", pay) | {"legs": [leg("assets:bank", "-100.01"), leg("assets:receivable", "100.01")]},
                undo("e", pay)
                | {"legs": [leg("assets:bank", "-100.00", "USD"), leg("assets:receivable", "100.00", "USD")]},
                undo("f", pay) | {"legs": [leg("assets:cash", "-100.00"), leg("assets:receivable", "100.00")]},
                undo("g", pay, description="why", metadata={"by": "me"}),
            ],
        ),
        row(
            "the scale of a reversed amount does not matter",
            [
                split,
                undo("back", split)
                | {"legs": [leg("assets:a", "-1.0050"), leg("assets:b", "-1.000"), leg("income", "2.005")]},
            ],
            [("assets", {}), ("income", {})],
        ),
        row(
            "what follows is part of the content",
            [
                pay,
                sale,
                back,
                without(back, "follows"),
                back | {"follows": {"kind": "reverses", "id": "sale-1"}},
                back,
            ],
        ),
        row(
            "follows is a kind and an id",
            [
                pay,
                back | {"follows": {"kind": "settles", "id": "pay-1"}},
                back | {"follows": {"kind": "reverses", "id": ""}},
                back | {"follows": {"kind": "reverses"}},
                back | {"follows": {"id": "pay-1"}},
                back | {"follows": {"kind": "reverses", "id": "pay-1", "note": "x"}},
                back | {"follows": {"kind": 1, "id": "pay-1"}},
                back | {"follows": "pay-1"},
                back | {"follows": None},
                back | {"follows": []},
                back,
            ],
        ),
        row(
            "follows names an id, not a key",
            [seven, undo("a", seven, follows={"kind": "reverses", "id": "order-7"}), undo("a", seven)],
        ),
        row(
            "a transaction cannot reverse itself",
            [move("a", "assets", "income") | {"follows": {"kind": "reverses", "id": "a"}}],
        ),
        row(
            "idempotency comes before recorded, accounts and follows",
            [
                pay,
                back,
                back | {"recorded": earlier},
                without(back, "recorded"),
                back | {"id": "retry", "key": "rev-1"},
                sale | {"id": "pay-1", "key": "k", "recorded": earlier},
            ],
        ),
        row(
            "recorded and then accounts are checked before follows",
            [
                pay | {"recorded": nine},
                undo("a", pay, recorded=earlier, effective="2026-01-01"),
                undo("b", pay, recorded=None, effective="2026-01-01"),
                undo("c", sale | {"legs": move("c", "nowhere", "income")["legs"]}),
            ],
        ),
    ]


def keyed_row(rng: random.Random, number: int) -> dict:
    """A random sequence of new transactions, retries under keys and ids, and reversals."""
    accounts = ["assets", "assets:bank", "assets:fees", "liabilities:tax", "equity", "income:sales"]
    dates = ["2026-02-28", "2026-03-01", "2026-03-02", "2026-04-01"]
    model = Journal()
    posts = []
    clock = datetime.datetime(2026, 3, 1, 9)
    for index in range(rng.randrange(6, 20)):
        clock += datetime.timedelta(milliseconds=rng.choice([0, 1, 1000, 3_600_000]))
        moment = clock.strftime("%Y-%m-%dT%H:%M:%S.000Z")
        if rng.random() < 0.05:
            moment = "2026-03-01T08:00:00.000Z"
        kind = rng.random()
        stored = [data for data in posts if data["id"] in model.by_id]
        if stored and kind < 0.3:
            target = rng.choice(stored)
            data = undo(f"r{index}", target, recorded=moment, effective=rng.choice(dates))
            if rng.random() < 0.6:
                data["effective"] = max(dates[-2], target["effective"])
            fault = rng.random()
            if fault < 0.06:
                data["legs"] = data["legs"][::-1]
            elif fault < 0.1:
                data["follows"] = {"kind": "reverses", "id": f"r{index + 1}"}
            if rng.random() < 0.2:
                data["key"] = f"undo {target['id']}"
        elif posts and kind < 0.55:  # something sent before, changed or not
            data = dict(rng.choice(posts))
            data["recorded"] = moment
            change = rng.randrange(6)
            if change == 1:
                data["id"] = f"again{index}"
            elif change == 2:
                data["key"] = f"other{rng.randrange(3)}"
            elif change == 3:
                data["id"] = f"again{index}"
                data.setdefault("key", rng.choice(posts)["id"])
            elif change == 4:
                data["effective"] = rng.choice([date for date in dates if date != data["effective"]])
            elif change == 5:
                data = without(data, "key")
        else:
            amount = money(Fraction(rng.randrange(1, 10**6), 100), "EUR", 2)["amount"]
            debit, credit = rng.sample(accounts, 2)
            data = move(f"t{index}", debit, credit, amount, recorded=moment, effective=rng.choice(dates))
            if rng.random() < 0.35:
                data["key"] = f"k{rng.randrange(6)}" if rng.random() < 0.7 else f"t{rng.randrange(12)}"
        posts.append(data)
        attempt(model.post, data)
    bounds = [{}, {"effective": rng.choice(dates)}, {"recorded": rng.choice(posts)["recorded"]}]
    balances = [(rng.choice(accounts), rng.choice(bounds)) for _ in range(6)]
    balances.append(("assets", {}))
    return row(f"random keys and reversals {number}", posts, balances, bounds)


def commit_rows() -> list:
    nine = "2026-03-01T09:00:00.000Z"
    later = "2026-03-01T10:00:00.000Z"
    earlier = "2026-03-01T08:59:59.999Z"
    a = move("a", "assets:bank", "income:sales", key="ka")
    other = move("o", "assets:bank", "income:sales", key="ko", recorded=later)
    back = undo("b", a, key="kb")
    second = undo("c", a, key="kc")
    fresh = move("n", "assets", "income")

    def commit(description, data, found, chart=None, expect=None):
        out = {"description": description}
        if chart is not None:
            out["chart"] = chart
        if expect is not None:
            out["expect"] = expect
        result = attempt(check_commit, data, found, chart, expect)
        out.update(
            transaction=data,
            found=found,
            result=result if isinstance(result, str) else result["error"],
        )
        return out

    def held(**found):
        found.setdefault("lastRecorded", nine)
        return found

    return [
        commit("an empty store", fresh, {}),
        commit("nothing found, after other commits", fresh, held()),
        commit("a retry", a, held(byKey=a, byId=a)),
        commit("a retry under a new id", a | {"id": "a2"}, held(byKey=a)),
        commit("the id with another key", a | {"key": "new"}, held(byId=a)),
        commit("the id and the key of two others", a | {"id": "o"}, held(byId=other, byKey=a, lastRecorded=later)),
        commit("the key with other content", a | {"effective": "2026-03-02"}, held(byKey=a, byId=a)),
        commit("no recorded", without(fresh, "recorded"), {}),
        commit("a retry without recorded", without(a, "recorded"), held(byKey=a, byId=a)),
        commit("recorded before the last", fresh | {"recorded": earlier}, held()),
        commit("recorded at the last", fresh, held()),
        commit("an account the chart does not type", move("n", "bank", "income"), {}),
        commit("an account the chart given types", move("n", "bank", "income"), {}, {"bank": {"type": "asset"}}),
        commit("a reversal", back, held(target=a)),
        commit("a reversal without its target", back, held()),
        commit("a reversal of what is reversed", second, held(target=a, targetFollowedBy=back)),
        commit("a retry of a reversal", back, held(byKey=back, byId=back, target=a, targetFollowedBy=back)),
        commit("a retry of a reversal without byId", back, held(byKey=back, target=a, targetFollowedBy=back)),
        commit("a retry of a reversal, the target not looked up", back, held(byKey=back, byId=back)),
        commit(
            "a retry of a reversal, what follows it looked up and the target not",
            back,
            held(byKey=back, byId=back, targetFollowedBy=back),
        ),
        commit("a reversal dated before its target", back | {"effective": "2026-02-28"}, held(target=a)),
        commit("a reversal with other legs", back | {"legs": a["legs"]}, held(target=a)),
        commit("byKey is another key's", fresh, held(byKey=a)),
        commit("byId is another id's", fresh, held(byId=a)),
        commit("target is not the one followed", back, held(target=other, lastRecorded=later)),
        commit("a target though nothing is followed", fresh, held(target=a)),
        commit("targetFollowedBy though nothing is followed", fresh, held(targetFollowedBy=back)),
        commit("targetFollowedBy follows something else", back, held(target=a, targetFollowedBy=other, lastRecorded=later)),
        commit("targetFollowedBy without target", second, held(targetFollowedBy=back)),
        commit("byId has the effective key and there is no byKey", a, held(byId=a)),
        commit("byKey has the id and there is no byId", a, held(byKey=a)),
        commit("byKey and byId are two transactions with one key", a, held(byId=a, byKey=a | {"id": "a2"})),
        commit("one id, two keys", a, held(byKey=a, byId=a | {"key": "new"})),
        commit("one id, two contents", a, held(byId=a, byKey=a | {"effective": "2026-03-02"})),
        commit("one id, two recorded times", a, held(byId=a, byKey=a | {"recorded": earlier})),
        commit(
            "the target has the id and there is no byId",
            fresh | {"id": "a", "follows": {"kind": "reverses", "id": "a"}},
            held(target=a),
        ),
        commit("the target has the key and there is no byKey", back | {"key": "ka"}, held(target=a)),
        commit("a transaction without lastRecorded", back, {"target": a}),
        commit("byKey without lastRecorded", a, {"byKey": a, "byId": a}),
        commit("recorded after lastRecorded", back, held(target=a, lastRecorded=earlier)),
        commit("a stored transaction without recorded", back, held(target=without(a, "recorded"))),
        commit("lastRecorded that is no time", fresh, {"lastRecorded": "2026-03-01"}),
        commit("lastRecorded that is no string", fresh, {"lastRecorded": 0}),
        commit("a stored transaction that breaks a rule", back, held(target=a | {"legs": []})),
        commit("a stored transaction of a later kind", back, held(target=a | {"follows": {"kind": "settles", "id": "x"}})),
        commit("a contradiction before a conflict", a | {"key": "new"}, {"byId": a}),
        *noted_commit_rows(commit, held),
        *rated_commit_rows(commit, held) + held_commit_rows(commit, held),
        *outputs_commit_rows(commit, held),
        *book_commit_rows(commit, held),
    ]


def note(on, account, amount, currency="EUR"):
    """A note or an expectation: `amount` is what is written."""
    return {"account": account, "on": on, "amount": {"amount": amount, "currency": currency}}


def noted(identifier, notes, legs=(), **more):
    """A transaction with notes, which `tx` writes after the legs."""
    return tx(identifier, list(legs), **more) | {"residuals": notes}


def expecting(*entries):
    return {"carried": list(entries)}


TAX = ("liabilities:tax", "income:rounding")
INTEREST = ("assets:receivable", "income:interest")


def residual_rows() -> list:
    nine = "2026-03-01T09:00:00.000Z"
    earlier = "2026-03-01T08:59:59.999Z"
    on, account = INTEREST
    everywhere = [(on, account, "EUR"), (account, on, "EUR"), ("assets", account, "EUR"), (on, account, "USD")]
    sale = move("s", "assets:bank", "income:sales")
    day = noted("day-1", [note(on, account, "-11/3650")], sale["legs"])
    alone = noted("alone", [note(on, account, "1/7300")])
    two = noted(
        "two",
        [note(on, account, "1/3"), note(on, account, "1/6"), note(on, account, "-5/7", "USD"), note(*TAX, "243/20000")],
    )
    back = undo("back", two)
    balances = [(name, {}) for name in ["assets", "income", "liabilities"]]

    def refused(description, fault):
        """One faulty note, alone and after a good one."""
        good = note(on, account, "1/7")
        return row(
            description,
            [noted("x", [fault]), noted("y", [good, fault]), noted("z", [good])],
            carried=[(on, account, "EUR")],
        )

    amounts = ["1", "1.5/2", "+1/2", " 1/2", "1/2 ", "01/2", "1/02", "-01/2", "1/-2", "--1/2", "1//2", "/2", "1/", "1/2/3", "", "1e2/1", "١/2"]
    rows = [
        row(
            "notes beside legs are carried by pair and currency, and change no report",
            [day, two],
            balances,
            carried=everywhere + [(*TAX, "EUR"), (on, account, "JPY"), (on, on, "EUR")],
        ),
        row(
            "a transaction of notes alone adds no row and no currency",
            [alone, noted("usd", [note(on, account, "1/3", "USD")])],
            balances,
            carried=everywhere,
        ),
        row(
            "a note's account needs no leg of its own, and an amount may round to nothing",
            [noted("n", [note("expenses:fees:card", "income:rounding", "1/1000", "JPY")])],
            [("expenses", {}), ("income", {})],
            carried=[("expenses:fees:card", "income:rounding", "JPY"), ("expenses:fees", "income:rounding", "JPY")],
        ),
        row(
            "what is carried has no account under `on` in it",
            [noted("a", [note("assets:a", "income", "1/3")]), noted("b", [note("assets:a:b", "income", "1/5")])],
            carried=[("assets:a", "income", "EUR"), ("assets:a:b", "income", "EUR"), ("assets", "income", "EUR")],
        ),
        row(
            "a sum is exact and in lowest terms, however far from 2^53, and may be zero",
            [
                noted("a", [note(on, account, "1/9007199254740993"), note(on, account, "1/9007199254740997")]),
                noted("b", [note(*TAX, "90071992547409931/7"), note(*TAX, "-90071992547409931/7")]),
                noted("c", [note("assets", "income", "1/6"), note("assets", "income", "1/10"), note("assets", "income", "1/15")]),
            ],
            carried=[(on, account, "EUR"), (*TAX, "EUR"), ("assets", "income", "EUR")],
        ),
        row(
            "a note not in lowest terms reads as its value",
            [
                noted("a", [note(on, account, "2/4")]),
                noted("a", [note(on, account, "1/2")]),
                noted("a", [note(on, account, "50/100")]),
                noted("b", [note(on, account, "-22/7300")]),
            ],
            carried=[(on, account, "EUR")],
        ),
        row(
            "notes are compared in order, by both accounts, currency and value",
            [
                two,
                two | {"residuals": two["residuals"]},
                two | {"residuals": two["residuals"][::-1]},
                two | {"residuals": two["residuals"][:-1]},
                two | {"residuals": two["residuals"] + [note(*TAX, "1/7")]},
                two | {"residuals": two["residuals"][:-1] + [note(*TAX, "243/20001")]},
                two | {"residuals": two["residuals"][:-1] + [note(*TAX, "243/20000", "USD")]},
                two | {"residuals": two["residuals"][:-1] + [note("assets", TAX[1], "243/20000")]},
                two | {"residuals": two["residuals"][:-1] + [note(TAX[0], "assets", "243/20000")]},
                without(two, "residuals") | {"legs": sale["legs"]},
                two,
            ],
            carried=everywhere,
        ),
        row(
            "an empty list of notes is none",
            [sale, sale | {"residuals": []}, noted("e", [])],
        ),
        row(
            "a transaction needs a leg or a note",
            [tx("a", []), noted("a", []), noted("a", [note(on, account, "1/7")])],
            carried=[(on, account, "EUR")],
        ),
        row(
            "notes don't balance the legs, and need no balance of their own",
            [
                noted("a", [note(on, account, "-1/100")], [leg("assets", "1.00"), leg("income", "-0.99")]),
                noted("b", [note(on, account, "1/1")]),
            ],
            carried=[(on, account, "EUR")],
        ),
        row(
            "both accounts of every note are typed by the chart",
            [
                noted("a", [note("cash", account, "1/7")]),
                noted("b", [note(on, "rounding", "1/7")]),
                noted("c", [note(on, account, "1/7"), note("cash", account, "1/7")]),
                noted("d", [note(on, account, "1/7"), note(on, "rounding", "1/7")]),
                noted("e", [note(on, account, "1/7")]),
            ],
            carried=[(on, account, "EUR"), ("cash", account, "EUR"), (on, "rounding", "EUR"), ("cash", "cash", "EUR")],
        ),
        row(
            "a chart given types a note's accounts",
            [noted("a", [note("till", "rounding", "1/7")])],
            chart={"till": {"type": "asset"}, "rounding": {"type": "income"}},
            carried=[("till", "rounding", "EUR")],
        ),
        row(
            "carried refuses a name that is none or has no type, and an unknown currency",
            [alone],
            carried=[
                ("assets:", account, "EUR"),
                (on, " income", "EUR"),
                ("cash", account, "EUR"),
                (on, "cash", "EUR"),
                (on, account, "XYZ"),
                (7, account, "EUR"),
                (on, None, "EUR"),
                (on, account, 978),
            ],
        ),
        row(
            "a reversal negates the notes in order, and a reversed pair carries nothing",
            [two, back, back, undo("again", back)],
            carried=everywhere + [(*TAX, "EUR")],
        ),
        row(
            "a reversed pair carries nothing",
            [day, undo("back", day)],
            balances,
            carried=everywhere,
        ),
        row(
            "a reversal has the target's notes negated, in order",
            [
                two,
                undo("a", two, residuals=two["residuals"]),
                undo("b", two, residuals=back["residuals"][::-1]),
                undo("c", two, residuals=back["residuals"][:-1]),
                undo("d", two, residuals=back["residuals"] + [note(*TAX, "1/7")]),
                without(undo("e", two), "residuals") | {"legs": sale["legs"]},
                undo("f", two, residuals=back["residuals"][:-1] + [note(*TAX, "-243/20001")]),
                undo("g", two, residuals=back["residuals"][:-1] + [note(*TAX, "-243/20000", "USD")]),
                undo("h", two, residuals=back["residuals"][:-1] + [note("assets", TAX[1], "-243/20000")]),
                undo("i", two, residuals=back["residuals"][:-1] + [note(TAX[0], "assets", "-243/20000")]),
                undo("j", two),
            ],
            carried=everywhere,
        ),
        row(
            "idempotency and recorded come before what a note or an expectation names",
            [
                day,
                day | {"recorded": earlier},
                noted("u", [note("cash", account, "1/7")], recorded=earlier),
                day | {"residuals": [note("cash", account, "1/7")]},
            ],
            expects={1: expecting(note("cash", account, "1/1")), 2: expecting(note(on, account, "9/1"))},
        ),
        row(
            "an expectation that holds writes, and one that does not stores nothing",
            [
                alone,
                noted("a", [note(on, account, "1/7")]),
                noted("b", [note(on, account, "1/7")]),
                noted("c", [note(on, account, "1/7")]),
                sale,
                sale | {"id": "t", "recorded": nine},
                sale | {"id": "v"},
            ],
            expects={
                0: expecting(note(on, account, "0/1")),
                1: expecting(note(on, account, "1/7300")),
                2: expecting(note(on, account, "1/7300")),
                3: {},
                4: expecting(note(*TAX, "0/1"), note(on, account, "1/1")),
                5: expecting(),
                6: expecting(note(on, account, "2087/7300"), note(*TAX, "0/1")),
            },
            carried=[(on, account, "EUR")],
        ),
        row(
            "an expectation is of one pair and currency, by value",
            [
                two,
                move("a", "assets", "income"),
                move("b", "assets", "income"),
                move("c", "assets", "income"),
                move("d", "assets", "income"),
                move("e", "assets", "income"),
                move("f", "assets", "income"),
            ],
            expects={
                1: expecting(note(account, on, "1/2")),
                2: expecting(note(on, account, "-5/7")),
                3: expecting(note("assets", account, "1/2")),
                4: expecting(note(on, on, "1/1")),
                5: expecting(note(on, account, "2/4"), note(on, account, "-5/7", "USD"), note(on, account, "0/1", "JPY")),
                6: expecting(note(on, on, "0/1")),
            },
        ),
        row(
            "the retry of what expected an amount is a duplicate although the amount has changed",
            [alone, noted("a", [note(on, account, "-1/7300")]), noted("a", [note(on, account, "-1/7300")])],
            expects={1: expecting(note(on, account, "1/7300")), 2: expecting(note(on, account, "1/7300"))},
            carried=[(on, account, "EUR")],
        ),
        row(
            "carried is checked after follows",
            [day, undo("a", day, follows={"kind": "reverses", "id": "nothing"}), undo("b", day)],
            expects={1: expecting(note(on, account, "1/1")), 2: expecting(note(on, account, "1/1"))},
        ),
        row(
            "the accounts of an expectation are typed, as those of a note",
            [
                move("a", "assets", "income"),
                move("b", "assets", "income"),
                move("c", "assets", "income"),
                move("d", "assets", "income"),
            ],
            expects={
                0: expecting(note("cash", account, "0/1")),
                1: expecting(note(on, "rounding", "0/1")),
                2: expecting(note(on, account, "0/1"), note("cash", account, "0/1")),
                3: expecting(note(on, account, "0/1")),
            },
        ),
        row(
            "an expectation that is none of the right shape stores nothing",
            [move(name, "assets", "income") for name in "abcdefghijk"],
            expects={
                0: expecting(note(on, account, "0/1"), note(on, account, "0/1")),
                1: expecting(note(*TAX, "0/1"), note(on, account, "0/1"), note(on, account, "1/1")),
                2: expecting(note(on, "assets:", "0/1")),
                3: expecting(note(on, account, "0/1"), note("assets:", account, "0/1")),
                4: expecting(note(on, account, "0.0")),
                5: expecting(note(on, account, "0/0")),
                6: {"carried": {}},
                7: {"carried": None},
                8: {"balance": []},
                9: expecting(without(note(on, account, "0/1"), "on")),
                10: expecting(note(on, account, "0/1") | {"why": "x"}),
            },
        ),
        *[refused(f"a note amount written '{text}' is refused", note(on, account, text)) for text in amounts],
        refused("a zero note is refused", note(on, account, "0/1")),
        refused("a zero note with a sign is refused", note(on, account, "-0/7")),
        refused("a zero denominator is refused", note(on, account, "1/0")),
        refused("an amount that is no string is refused", note(on, account, 7)),
        refused("an unknown currency is refused", note(on, account, "1/7", "XYZ")),
        refused("a note on an account name that is none is refused", note("assets:", account, "1/7")),
        refused("a note to an account name that is none is refused", note(on, "income: x", "1/7")),
        refused("a note to the account it is on is refused", note(on, on, "1/7")),
        refused("an unknown field of a note is refused", note(on, account, "1/7") | {"why": "x"}),
        refused("an unknown field of a note amount is refused", {"on": on, "account": account, "amount": {"amount": "1/7", "currency": "EUR", "why": "x"}}),
        refused("a note without on is refused", without(note(on, account, "1/7"), "on")),
        refused("a note without an account is refused", without(note(on, account, "1/7"), "account")),
        refused("a note without an amount is refused", without(note(on, account, "1/7"), "amount")),
        refused("a note that is no object is refused", "1/7"),
        row(
            "residuals that are no list are refused",
            [sale | {"residuals": value} for value in [None, {}, "", 0]],
        ),
    ]
    return rows


def booked(identifier, rates, **more):
    """A transaction of the caller's own legs, with rates."""
    return move(identifier, "assets:bank", "income:sales", rates=rates, **more)


def rate_faults() -> list:
    """Rates that break one rule each, at the top and in the trail. The limit of 100 levels has no row:
    JSON that deep is more than some readers parse."""
    quoted = EUR_USD | {"quote": {"rate": "1.083712"}}
    scaled = EUR_USD | {"quote": {"rate": "108.3712", "per": 100}}
    turned = {"from": "USD", "to": "EUR", "rate": "0.8", "quote": {"rate": "1.25", "inverted": True}}
    bad = [
        ("no from", without(EUR_USD, "from")),
        ("no to", without(EUR_USD, "to")),
        ("no rate", without(EUR_USD, "rate")),
        ("an empty from", EUR_USD | {"from": ""}),
        ("an empty to", EUR_USD | {"to": ""}),
        ("a from that is no string", EUR_USD | {"from": 1}),
        ("a rate that is a number", EUR_USD | {"rate": 2}),
        ("a rate that is no number's text", EUR_USD | {"rate": "one"}),
        ("a rate with a comma", EUR_USD | {"rate": "1,5"}),
        ("a rate of zero", EUR_USD | {"rate": "0"}),
        ("a rate below zero", EUR_USD | {"rate": "-1.5"}),
        ("a rate over zero", EUR_USD | {"rate": "1/0"}),
        ("a source that is no string", EUR_USD | {"source": 1}),
        ("a type that is null", EUR_USD | {"type": None}),
        ("an asOf that is no day", EUR_USD | {"asOf": "2026-02-30"}),
        ("an asOf that is no string", EUR_USD | {"asOf": 20260301}),
        ("an availableAt without milliseconds", EUR_USD | {"availableAt": "2026-03-01T09:00:00Z"}),
        ("a validUntil with an offset", EUR_USD | {"validUntil": "2026-03-01T09:00:00.000+01:00"}),
        ("a field a rate doesn't have", EUR_USD | {"bid": "1"}),
        ("a quote that is a string", EUR_USD | {"quote": "1.083712"}),
        ("a quote without its rate", EUR_USD | {"quote": {"per": 1}}),
        ("a quote with an unknown field", EUR_USD | {"quote": {"rate": "1.083712", "side": "bid"}}),
        ("a quote of another rate", EUR_USD | {"quote": {"rate": "1.083713"}}),
        ("a quote per the wrong units", EUR_USD | {"quote": {"rate": "108.3712", "per": 10}}),
        ("a quote per nothing", EUR_USD | {"quote": {"rate": "1.083712", "per": 0}}),
        ("a quote per a number that is not safe", EUR_USD | {"rate": "1", "quote": {"rate": "9007199254740992", "per": 9007199254740992}}),
        ("a quote per a half", EUR_USD | {"quote": {"rate": "0.541856", "per": 0.5}}),
        ("a quote per a string", EUR_USD | {"quote": {"rate": "108.3712", "per": "100"}}),
        ("a quote inverted by a string", EUR_USD | {"quote": {"rate": "1.083712", "inverted": "no"}}),
        ("a quote that should be inverted", without(turned, "quote") | {"quote": {"rate": "1.25"}}),
        ("a derivedFrom that is no list", EUR_USD | {"derivedFrom": {}}),
        ("a derivedFrom that holds no rate", EUR_USD | {"derivedFrom": [1]}),
        ("a second rate in the trail that is wrong", EUR_USD | {"derivedFrom": [EUR_USD, EUR_USD | {"rate": "0"}]}),
        ("an unknown field deep in the trail", EUR_USD | {"derivedFrom": [EUR_USD | {"derivedFrom": [EUR_USD | {"x": 1}]}]}),
        ("a rate of 1001 decimals", EUR_USD | {"rate": "0." + "1" * 1001}),
        ("a rate with an exponent beyond 1000", EUR_USD | {"rate": "1e1001"}),
    ]
    good = [
        ("a quote of the rate itself", quoted),
        ("a quote per 100", scaled),
        ("an inverted quote", turned),
        ("times as toJSON writes them", EUR_USD | {"asOf": "2026-03-01", "availableAt": "2026-03-01T09:00:00.000Z"}),
        ("currencies this program doesn't know", {"from": "points", "to": "ZZZ", "rate": "2"}),
        ("a currency to itself, in a trail", {"from": "EUR", "to": "EUR", "rate": "1"}),
        ("an empty source", EUR_USD | {"source": ""}),
        ("an empty derivedFrom", EUR_USD | {"derivedFrom": []}),
        ("every field", COMPOSITE),
        ("a rate over a fraction, as ratio() reads it", EUR_USD | {"rate": "1/2/2"}),
        ("a rate of 1000 decimals", EUR_USD | {"rate": "0." + "1" * 1000}),
    ]
    return bad, good


def rate_rows() -> list:
    bad, good = rate_faults()
    rows = [row(f"a rate with {name}", [booked("a", [rate])]) for name, rate in bad]
    rows += [row(f"rates kept: {name}", [booked("a", [rate])]) for name, rate in good]
    one = booked("a", [EUR_USD, COMPOSITE], key="k")
    retry = lambda rates, identifier="b": booked(identifier, rates, key="k")
    other = lambda change: retry([EUR_USD, COMPOSITE | change])
    deep = COMPOSITE | {"derivedFrom": [COMPOSITE["derivedFrom"][0], COMPOSITE["derivedFrom"][1] | {"source": "other"}]}
    reordered = dict(reversed(list(EUR_USD.items())))
    reverse = undo("u", booked("a", [EUR_USD]))
    rows += [
        row("the second rate is wrong", [booked("a", [EUR_USD, EUR_USD | {"rate": "0"}])]),
        row("rates that are no list", [booked("a", EUR_USD)]),
        row("rates that are null", [booked("a", None)]),
        row("an empty list of rates is none", [booked("a", [], key="k"), move("b", "assets:bank", "income:sales", key="k")]),
        row("rates alone are no transaction", [tx("a", [], rates=[EUR_USD])]),
        row("a retry with the same rates", [one, retry([EUR_USD, COMPOSITE])]),
        row("a retry with the fields of a rate in another order", [one, retry([reordered, COMPOSITE])]),
        row("the rates in another order", [one, retry([COMPOSITE, EUR_USD])]),
        row("one rate less", [one, retry([EUR_USD])]),
        row("no rates", [one, move("b", "assets:bank", "income:sales", key="k")]),
        row("rates added", [move("a", "assets:bank", "income:sales", key="k"), retry([EUR_USD])]),
        row("the same value in other digits", [one, retry([EUR_USD | {"rate": "1.0837120"}, COMPOSITE])]),
        row("another source in the trail", [one, retry([EUR_USD, deep])]),
        row("another validUntil", [one, other({"validUntil": "2026-03-03"})]),
        row("without its type", [one, retry([EUR_USD, without(COMPOSITE, "type")])]),
        row("an empty derivedFrom is none", [one, retry([EUR_USD | {"derivedFrom": []}, COMPOSITE])]),
        row("a quote of the same digits added", [one, retry([EUR_USD | {"quote": {"rate": "1.083712"}}, COMPOSITE])]),
        row("a reversal has no rates", [booked("a", [EUR_USD]), reverse]),
        row("a reversal with rates is refused", [booked("a", [EUR_USD]), reverse | {"rates": [EUR_USD]}]),
        row("a reversal with an empty list of rates", [booked("a", [EUR_USD]), reverse | {"rates": []}]),
    ]
    return rows


def converted_row(rng: random.Random, number: int) -> dict:
    """Exchanges, settlements of what they carry, reversals and retries."""
    journal, posts = Journal(), []
    pairs = set()
    queries = set()
    for step in range(rng.randrange(6, 14)):
        identifier = f"t{step}"
        choice = rng.random()
        carried = [(key, value) for key, value in journal.sums.items() if abs(value) * 10 ** EXPONENT[key[2]] >= 1]
        if posts and choice < 0.15:
            data = rng.choice(posts) | {"id": f"again{step}"}
            data.setdefault("key", data["id"])
        elif posts and choice < 0.3:
            data = undo(identifier, rng.choice(posts))
        elif carried and choice < 0.6:
            (on, account, currency), value = rng.choice(carried)
            made = settle(value, currency, on, account, identifier, effective="2026-03-01", recorded="2026-03-01T09:00:00.000Z")
            data = made[0]
        else:
            fields = random_fx(rng, identifier)
            fields["rounding"] = rng.choice(MODES)
            data = exchange(fields)
        posts.append(data)
        attempt(journal.post, data)
        for item in data.get("residuals", []):
            queries.add((item["on"], item["account"], item["amount"]["currency"]))
    return row(
        f"random conversions {number}",
        posts,
        [("assets", {}), ("equity", {}), ("equity:trading", {}), ("income", {})],
        carried=sorted(queries),
    )


def noted_row(rng: random.Random, number: int) -> dict:
    """A random sequence of notes, settlements with their expectations, reversals and retries."""
    ons = ["assets:receivable", "liabilities:tax", "assets:fx"]
    tos = ["income:rounding", "income:interest"]
    currencies = ["EUR", "JPY", "KWD"]
    model = Journal()
    posts, expects = [], {}
    clock = datetime.datetime(2026, 3, 1, 9)
    pairs = [(rng.choice(ons), rng.choice(tos), rng.choice(currencies)) for _ in range(3)]

    def value():
        denominator = rng.choice([3, 7, 100, 3650, 36500, rng.randrange(1, 10**6)])
        sign = rng.choice([1, -1])
        return Fraction(sign * rng.randrange(1, 3 * denominator), denominator * rng.choice([1, 10, 100]))

    for index in range(rng.randrange(8, 24)):
        clock += datetime.timedelta(milliseconds=rng.choice([0, 1, 1000]))
        moment = clock.strftime("%Y-%m-%dT%H:%M:%S.") + f"{clock.microsecond // 1000:03d}Z"
        kind = rng.random()
        stored = [data for data in posts if data["id"] in model.by_id]
        expect = None
        data = None
        if kind < 0.3:  # settle a pair, sometimes from a stale amount
            on, account, currency = rng.choice(pairs)
            carried = model.sums.get((on, account, currency), Fraction(0))
            if rng.random() < 0.2:
                carried += rng.choice([1, -1]) * Fraction(rng.choice([1, 100, 1000]), rng.choice([1, 7]))
            made = settle(carried, currency, on, account, f"s{index}", recorded=moment)
            if made is not None:
                data, expect = made
        elif stored and kind < 0.4:
            target = rng.choice(stored)
            data = undo(f"r{index}", target, recorded=moment, effective="2026-04-01")
        elif posts and kind < 0.5:
            position = rng.randrange(len(posts))
            data, expect = posts[position], expects.get(position)
            if rng.random() < 0.3:
                data = data | {"id": f"again{index}", "key": data.get("key", data["id"])}
        if data is None:
            notes = []
            for _ in range(rng.choice([1, 1, 2, 3])):
                on, account, currency = rng.choice(pairs)
                notes.append(note(on, account, exact_text(value()), currency))
            legs = []
            if rng.random() < 0.4:
                legs = move("x", "assets:bank", "income:sales", "1.00")["legs"]
            data = noted(f"t{index}", notes, legs, recorded=moment, effective=rng.choice(["2026-03-01", "2026-03-02"]))
        if expect is not None:
            expects[len(posts)] = expect
        posts.append(data)
        attempt(model.post, data, expect)
    queries = sorted(set(pairs)) + [(rng.choice(ons), rng.choice(tos), rng.choice(currencies))]
    return row(
        f"random notes and settlements {number}",
        posts,
        [("assets", {}), ("income", {})],
        expects=expects,
        carried=queries,
    )


def settle(carried: Fraction, currency: str, on: str, account: str, identifier: str, **fields):
    """The transaction and the expectation of a settlement, or None."""
    for name in (on, account):
        if not valid_account(name):
            raise Refused("range")
    if on == account:
        raise Refused("range")
    fields.setdefault("effective", "2026-03-31")
    check_date(fields["effective"])
    if "recorded" in fields and fields["recorded"] is not None:
        check_instant(fields["recorded"])
    if identifier == "" or fields.get("key") == "":
        raise Refused("range")
    scale = EXPONENT[currency]
    minor = abs(carried.numerator) * 10**scale // carried.denominator
    if minor == 0:
        return None
    whole = Fraction(minor if carried > 0 else -minor, 10**scale)
    legs = [
        leg(on, money(whole, currency, scale)["amount"], currency),
        leg(account, money(-whole, currency, scale)["amount"], currency),
    ]
    effective = fields.pop("effective")
    recorded = fields.pop("recorded", "2026-03-31T09:00:00.000Z")
    data = noted(identifier, [note(on, account, exact_text(-whole), currency)], legs, effective=effective, recorded=recorded, **fields)
    return data, expecting(note(on, account, exact_text(carried), currency))


def settle_rows() -> list:
    on, account = INTEREST

    def made(about, carried, currency="EUR", on=on, account=account, **fields):
        given = {"id": "settle-1", "effective": "2026-03-31", **fields}
        out = {
            "description": about,
            "carried": {"amount": exact_text(carried), "currency": currency},
            "on": on,
            "account": account,
            "fields": given,
        }
        rest = {name: value for name, value in given.items() if name != "id"}
        rest.setdefault("recorded", None)
        result = attempt(lambda: settle(carried, currency, on, account, given["id"], **rest))
        if isinstance(result, tuple):
            data, expect = result
            if "recorded" not in given:
                data = without(data, "recorded")
            result = {"transaction": data, "expect": expect}
        out["result"] = result
        return out

    half = Fraction(1, 200)
    return [
        made("thirty days of interest: the whole cents, toward zero", Fraction(-33, 365)),
        made("the other sign", Fraction(33, 365)),
        made("one cent exactly", Fraction(1, 100)),
        made("less than a cent is nothing to post", Fraction(99, 10000)),
        made("less than a cent below zero", Fraction(-99, 10000)),
        made("zero", Fraction(0)),
        made("half a cent is not rounded up", half),
        made("a cent and a half keeps the half", Fraction(3, 200)),
        made("a currency with no decimals", Fraction(-7, 2), "JPY"),
        made("less than one yen", Fraction(1, 2), "JPY"),
        made("a currency with three decimals", Fraction(12345, 10000), "KWD"),
        made("beyond 2^53 minor units", Fraction(10**20 + 1, 7)),
        made("every other field is taken", Fraction(1, 3), recorded="2026-03-31T09:00:00.000Z", key="k", description="d", metadata={"a": "b"}),
        made("the account it is on, though nothing is carried", Fraction(0), account=on),
        made("an account name that is none, though nothing is carried", Fraction(0), account="income:"),
        made("an on that is none, though nothing is carried", Fraction(0), on=""),
        made("a date that is none, though nothing is carried", Fraction(0), effective="2026-02-30"),
        made("a recorded that is none, though nothing is carried", Fraction(0), recorded="2026-03-31"),
        made("an empty id, though nothing is carried", Fraction(0), id=""),
        made("an empty key, though nothing is carried", Fraction(0), key=""),
    ]


MODES = ("halfEven", "halfExpand", "halfTrunc", "halfCeil", "halfFloor", "expand", "trunc", "ceil", "floor")


def round_units(value: Fraction, mode: str) -> int:
    """`value` as a whole number, rounded by the mode."""
    low = value.numerator // value.denominator
    if value == low:
        return low
    if mode == "unnecessary":
        raise Refused("range")
    high = low + 1
    toward_zero, away = (low, high) if value > 0 else (high, low)
    simple = {"floor": low, "ceil": high, "trunc": toward_zero, "expand": away}
    if mode in simple:
        return simple[mode]
    half = value - low
    if half != Fraction(1, 2):
        return low if half < Fraction(1, 2) else high
    ties = {"halfEven": low if low % 2 == 0 else high, "halfExpand": away, "halfTrunc": toward_zero,
            "halfCeil": high, "halfFloor": low}
    return ties[mode]


def money_text(value: Fraction, scale: int) -> str:
    units = value * 10**scale
    assert units.denominator == 1
    digits = str(abs(units.numerator)).rjust(scale + 1, "0")
    if scale:
        digits = f"{digits[:-scale]}.{digits[-scale:]}"
    return ("-" if units < 0 else "") + digits


def exchange(data: dict) -> dict:
    """The transaction of an exchange, from its fields: the amount as Money's JSON and the rate as
    `toJSON()` writes it."""
    fields = dict(data)
    taken = ("from", "to", "trading", "account", "amount", "rate", "rounding")
    source, target, trading, account, amount, rate, rounding = (fields.pop(name, None) for name in taken)
    if set(fields) - {"id", "effective", "recorded", "key", "description", "metadata"}:
        raise Refused("type")
    names = (source, target, trading, account)
    if not all(isinstance(name, str) for name in names):
        raise Refused("type")
    if not all(valid_account(name) for name in names) or trading in (source, target, account):
        raise Refused("range")
    text, currency = amount["amount"], amount["currency"]
    given = Fraction(text)
    if given == 0:
        raise Refused("range")
    rate = read_rate(rate)
    if rate["from"] == rate["to"] or rate["to"] not in EXPONENT:
        raise Refused("range")
    if currency != rate["from"]:
        raise Refused("type")
    into, scale = rate["to"], EXPONENT[rate["to"]]
    exact = given * read_ratio(rate["rate"])
    value = Fraction(round_units(exact * 10**scale, rounding or "halfExpand"), 10**scale)
    back = money_text(-given, max(EXPONENT[currency], len(text.partition(".")[2])))
    there = money_text(given, max(EXPONENT[currency], len(text.partition(".")[2])))
    legs = [leg(source, back, currency), leg(trading, there, currency)]
    if value != 0:
        legs += [leg(trading, money_text(-value, scale), into), leg(target, money_text(value, scale), into)]
    made = {"version": 1}
    made.update({name: value for name, value in fields.items() if (name, value) not in (("description", ""), ("metadata", {}))})
    made["legs"] = legs
    if value != exact:
        made["residuals"] = [note(trading, account, exact_text(value - exact), into)]
    made["rates"] = [rate]
    read_transaction(made)
    return made


EUR_USD = {"from": "EUR", "to": "USD", "rate": "1.083712"}
# every field a rate has: a composite of a quoted one and an inverse, with dates
COMPOSITE = {
    "from": "EUR",
    "to": "JPY",
    "rate": "162.5568",
    "asOf": "2026-02-27",
    "availableAt": "2026-02-27T15:00:00.000Z",
    "validUntil": "2026-03-02",
    "type": "mid",
    "derivedFrom": [
        EUR_USD | {"source": "desk", "asOf": "2026-02-27", "type": "mid", "validUntil": "2026-03-02"},
        {
            "from": "USD",
            "to": "JPY",
            "rate": "150",
            "source": "board",
            "asOf": "2026-02-27",
            "availableAt": "2026-02-27T15:00:00.000Z",
            "type": "mid",
            "quote": {"rate": "15000", "per": 100},
        },
    ],
}


def fx(identifier="fx", amount="100.00", currency="EUR", rate=EUR_USD, **more):
    data = {
        "from": f"assets:bank:{currency.lower()}",
        "to": f"assets:bank:{rate['to'].lower()}",
        "trading": "equity:trading",
        "account": "income:rounding",
        "amount": {"amount": amount, "currency": currency},
        "rate": rate,
        "id": identifier,
        "effective": "2026-03-01",
        "recorded": "2026-03-01T09:00:00.000Z",
    }
    data.update(more)
    return data


def exchange_row(description: str, data: dict) -> dict:
    return {"description": description, "fields": data, "result": attempt(lambda: {"transaction": exchange(data)})}


def exchange_rows() -> list:
    whole = {"from": "EUR", "to": "USD", "rate": "1.25"}
    half = {"from": "EUR", "to": "USD", "rate": "1.005"}
    tiny = {"from": "JPY", "to": "KWD", "rate": "0.000001"}
    rows = [
        ("100 EUR to dollars: the legs, the note and the rate", fx()),
        ("the other sign mirrors them all", fx(amount="-100.00")),
        ("no note when nothing is left out", fx(rate=whole)),
        ("a value of zero has no legs in its currency", fx(amount="1", currency="JPY", rate=tiny)),
        ("a value of zero, the other sign", fx(amount="-1", currency="JPY", rate=tiny)),
        ("from and to may be one account", fx(**{"from": "assets:wallet", "to": "assets:wallet"})),
        ("account may be from", fx(account="assets:bank:eur")),
        ("a composite rate with a quote and dates, into no decimals", fx(rate=COMPOSITE, amount="10.01")),
        ("into three decimals", fx(rate={"from": "EUR", "to": "KWD", "rate": "0.33355"}, amount="3.00")),
        ("an amount finer than its currency keeps its decimals", fx(amount="1.005")),
        ("a rate as num/den", fx(rate={"from": "EUR", "to": "USD", "rate": "10/9"})),
        ("beyond 2^53 minor units", fx(amount="900000000000000.01")),
        ("every other field is taken", fx(key="k", description="d", metadata={"a": "b"})),
        ("an empty description and metadata are left out", fx(description="", metadata={})),
        ("the rate's dates are not compared with effective", fx(rate=COMPOSITE, effective="2027-01-01")),
        ("exact, so that unnecessary passes", fx(rate=whole, rounding="unnecessary")),
        ("unnecessary, though something is left out", fx(rounding="unnecessary")),
        ("trading is from", fx(trading="assets:bank:eur")),
        ("trading is to", fx(trading="assets:bank:usd")),
        ("trading is account", fx(account="equity:trading")),
        ("trading is account, with nothing to note", fx(account="equity:trading", rate=whole)),
        ("a from that is no account name", fx(**{"from": "assets:"})),
        ("a to that is none", fx(to="")),
        ("a trading that is none", fx(trading="equity: x")),
        ("an account that is none, with nothing to note", fx(account=":", rate=whole)),
        ("a zero amount", fx(amount="0.00")),
        ("an amount in another currency than the rate takes", fx(currency="USD")),
        ("a rate from a currency to itself", fx(rate={"from": "EUR", "to": "EUR", "rate": "2"})),
        ("an unknown target currency", fx(rate={"from": "EUR", "to": "ZZZ", "rate": "2"})),
        ("an empty id", fx(identifier="")),
        ("a date that is none", fx(effective="2026-02-30")),
    ]
    # each mode on a tie of both signs and on a remainder of both signs
    for mode in MODES:
        for amount in ("1.00", "-1.00", "3.00", "-3.00"):
            rows.append((f"{mode} of {amount} at a tie", fx(amount=amount, rate=half, rounding=mode)))
        for amount in ("100.00", "-100.00"):
            rows.append((f"{mode} of {amount}", fx(amount=amount, rounding=mode)))
    return [exchange_row(description, data) for description, data in rows]


def sevenths(rng: random.Random) -> str:
    """A rate as num/den in lowest terms, whose decimals don't end."""
    den = rng.choice([7, 11, 13])
    return f"{rng.randrange(0, 9) * den + rng.randrange(1, den)}/{den}"


def random_fx(rng: random.Random, identifier: str) -> dict:
    currency, into = rng.sample(["EUR", "USD", "JPY", "KWD"], 2)
    scale = EXPONENT[currency]
    units = rng.choice([1, -1]) * rng.choice([1, 5, rng.randrange(1, 10**4), rng.randrange(1, 10**12)])
    places = rng.randrange(0, 7)
    text = money_text(Fraction(rng.randrange(1, 10**7), 10**places), places)
    rate = {"from": currency, "to": into, "rate": text if rng.random() < 0.8 else sevenths(rng)}
    return fx(identifier, money_text(Fraction(units, 10**scale), scale), currency, rate,
              **{"from": "assets:bank", "to": "assets:bank", "rounding": rng.choice(MODES)})


def hold(identifier, legs, expires=None, **more):
    return tx(identifier, legs, pending={} if expires is None else {"expires": expires}, **more)


def resolve(identifier, kind, of, legs=(), **more):
    more.setdefault("effective", of["effective"])
    return tx(identifier, list(legs), follows={"kind": kind, "id": of["id"]}, **more)


def pair(debit, credit, amount, currency="EUR"):
    return [leg(debit, amount, currency), leg(credit, "-" + amount, currency)]


def floored(*amounts):
    return {"floor": [{"amount": amount, "currency": currency} for amount, currency in amounts]}


NINE = "2026-03-01T09:00:00.000Z"
TEN = "2026-03-01T10:00:00.000Z"
BEFORE_TEN = "2026-03-01T09:59:59.999Z"
NOON = "2026-03-01T12:00:00.000Z"


def held_rows() -> list:
    """Holds, captures, voids, expiries, what is available and the open holds."""
    bank, sales, card = "assets:bank", "income:sales", "assets:card"
    paid = tx("paid", pair(bank, sales, "100.00"))
    authorised = hold("h", pair(card, bank, "30.00"), expires=TEN)
    part = pair(card, bank, "25.00")
    void = resolve("v", "voids", authorised)
    capture = resolve("c", "captures", authorised, part)
    expiry = resolve("x", "expires", authorised, recorded=TEN)
    accounts = ["assets", bank, card, "income"]
    ats = [{}, {"effective": "2026-02-28"}, {"recorded": NINE}]

    def steps(description, posts, available=accounts, holds=ats, **more):
        more.setdefault("balances", [(name, {}) for name in available])
        return row(description, posts, available=available, holds=holds, **more)

    def refused(description, data):
        return steps(description, [paid, authorised, data], holds=[{}])

    rows = [
        steps("a hold is not posted, and lowers what it takes from", [paid, authorised]),
        steps("a capture in full", [paid, authorised, resolve("c", "captures", authorised, authorised["legs"])]),
        steps("a partial capture releases the rest", [paid, authorised, capture]),
        steps("a void releases all", [paid, authorised, void]),
        steps("an expiry at the time it expires", [paid, authorised, expiry]),
        steps("a void after the hold expired", [paid, authorised, void | {"recorded": NOON}]),
        steps("an expired hold keeps reserving", [paid, authorised, tx("later", pair(bank, sales, "1.00"), recorded=NOON)]),
        steps("a capture just before the hold expires", [paid, authorised, capture | {"recorded": BEFORE_TEN}]),
        refused("a capture at the time the hold expires", capture | {"recorded": TEN}),
        refused("an expiry just before the hold expires", expiry | {"recorded": BEFORE_TEN}),
        steps(
            "an expiry of a hold that doesn't expire",
            [hold("h", pair(card, bank, "30.00")), resolve("x", "expires", authorised, recorded=NOON)],
        ),
        steps("a capture without a stored target", [paid, capture]),
        steps("a void without a stored target", [paid, void]),
        refused("a capture of a transaction that is no hold", resolve("c2", "captures", paid, pair(card, bank, "1.00"))),
        refused("a void of a transaction that is no hold", resolve("v2", "voids", paid)),
        steps("a void of a void", [authorised, void, resolve("v2", "voids", void)]),
        steps("a capture of a capture", [authorised, capture, resolve("c2", "captures", capture, part)]),
    ]
    for first, was in ((capture, "captured"), (void, "voided"), (expiry, "expired")):
        for second, now in ((capture, "captured"), (void, "voided"), (expiry, "expired")):
            later = second | {"id": "second", "recorded": TEN if second is expiry or first is expiry else NINE}
            rows.append(steps(f"a hold {was}, then {now}", [authorised, first, later], holds=[{}]))
    rows += [
        refused("a capture effective before the hold", capture | {"effective": "2026-02-28"}),
        refused("a void effective before the hold", void | {"effective": "2026-02-28"}),
        steps("a capture effective after the hold", [paid, authorised, capture | {"effective": "2026-04-01"}], holds=[{}, {"effective": "2026-03-01"}]),
        steps("a resolution recorded later", [paid, authorised, void | {"recorded": NOON}], holds=[{}, {"recorded": NINE}, {"recorded": NOON}]),
        refused("a capture of more than the hold", resolve("c", "captures", authorised, pair(card, bank, "30.01"))),
        refused("a capture from an account the hold lacks", resolve("c", "captures", authorised, pair(card, "assets:other", "1.00"))),
        refused("a capture to an account the hold lacks", resolve("c", "captures", authorised, pair("assets:other", bank, "1.00"))),
        refused("a capture in a currency the hold lacks", resolve("c", "captures", authorised, part + pair(card, bank, "1.00", "USD"))),
        refused("a capture the other way round", resolve("c", "captures", authorised, pair(bank, card, "1.00"))),
    ]
    split = hold("s", [leg(card, "10.00"), leg(card, "10.00"), leg(bank, "-20.00")])
    rows += [
        steps("a capture takes the total of two equal legs", [split, resolve("c", "captures", split, pair(card, bank, "20.00"))]),
        steps("a capture over the total of two equal legs", [split, resolve("c", "captures", split, pair(card, bank, "20.01"))]),
        steps(
            "a capture in two legs whose total is over",
            [split, resolve("c", "captures", split, [leg(card, "12.00"), leg(card, "8.01"), leg(bank, "-20.01")])],
        ),
    ]
    two = hold("two", pair(card, bank, "30.00") + pair("assets:points", "liabilities:points", "500", "JPY"))
    rows += [
        steps("a capture of one currency of two", [two, resolve("c", "captures", two, pair(card, bank, "5.00"))]),
        steps(
            "a capture over in the second currency",
            [two, resolve("c", "captures", two, pair(card, bank, "5.00") + pair("assets:points", "liabilities:points", "501", "JPY"))],
        ),
        steps("a capture finer than the hold", [authorised, resolve("c", "captures", authorised, pair(card, bank, "29.999"))]),
    ]
    # reversals
    back = undo("r", capture)
    rows += [
        steps("a reversal of a capture leaves the hold resolved", [paid, authorised, capture, back, void]),
        steps("a reversal of that reversal", [paid, authorised, capture, back, undo("rr", back)]),
        refused("a reversal of a hold", undo("r", authorised)),
        steps("a reversal of a void", [authorised, void, undo("r", capture) | {"follows": {"kind": "reverses", "id": "v"}}]),
        steps("a reversal of an expiry", [authorised, expiry, undo("r", capture, recorded=TEN) | {"follows": {"kind": "reverses", "id": "x"}}]),
        steps("a reversal of a captured hold", [authorised, capture, undo("r", authorised)]),
    ]
    # what a transaction of each kind may hold
    noted_capture = note("assets:bank", "income:rounding", "1/7")
    rows += [
        steps("a capture with notes of its own", [authorised, capture | {"residuals": [noted_capture]}], carried=[("assets:bank", "income:rounding", "EUR")]),
        steps("a capture with rates of its own", [authorised, capture | {"rates": [EUR_USD]}]),
        steps("a hold with rates", [authorised | {"rates": [EUR_USD]}]),
    ]
    for name, data in (
        ("a hold with a note", authorised | {"residuals": [noted_capture]}),
        ("a hold of notes alone", authorised | {"legs": [], "residuals": [noted_capture]}),
        ("a hold without legs", authorised | {"legs": []}),
        ("a hold that follows", authorised | {"follows": {"kind": "captures", "id": "paid"}}),
        ("a hold that reverses", undo("h", paid, pending={})),
        ("expires at recorded", authorised | {"recorded": TEN}),
        ("expires before recorded", authorised | {"recorded": NOON}),
        ("expires that is no instant", authorised | {"pending": {"expires": "2026-03-01"}}),
        ("expires that is no string", authorised | {"pending": {"expires": 5}}),
        ("pending with another field", authorised | {"pending": {"until": TEN}}),
        ("pending that is null", authorised | {"pending": None}),
        ("pending that is a list", authorised | {"pending": []}),
        ("pending that is true", authorised | {"pending": True}),
        ("a void with legs", void | {"legs": part}),
        ("a void with a note", void | {"residuals": [noted_capture]}),
        ("a void with rates", void | {"rates": [EUR_USD]}),
        ("a void that is pending", void | {"pending": {}}),
        ("an expiry with legs", expiry | {"legs": part}),
        ("an expiry with a note", expiry | {"residuals": [noted_capture]}),
        ("a capture without legs", capture | {"legs": []}),
        ("a capture of notes alone", capture | {"legs": [], "residuals": [noted_capture]}),
        ("a capture that doesn't balance", capture | {"legs": part[:1]}),
    ):
        rows.append(steps(name, [data], holds=[{}]))
    # idempotency
    keyed = authorised | {"key": "k"}
    rows += [
        steps("a retry of a hold", [keyed, keyed | {"id": "again", "recorded": NINE}]),
        steps("the key as a plain transaction", [keyed, without(keyed, "pending")]),
        steps("the key with another expiry", [keyed, keyed | {"pending": {"expires": NOON}}]),
        steps("the key without the expiry", [keyed, keyed | {"pending": {}}]),
        steps("the key of a hold without an expiry as a plain transaction", [keyed | {"pending": {}}, without(keyed, "pending")]),
        steps("the key of a plain transaction as such a hold", [without(keyed, "pending"), keyed | {"pending": {}}]),
        steps("a void sent again", [authorised, void, void | {"recorded": NOON}]),
        steps("a void sent again as a capture", [authorised, void, resolve("v", "captures", authorised, part)]),
        steps("a void sent again as an expiry", [authorised, void, resolve("v", "expires", authorised)]),
        steps("a retry of a capture, expired since", [authorised, capture, capture | {"recorded": NOON}]),
    ]
    # what is available
    moved = hold("m", pair("assets:savings", bank, "30.00"))
    both = hold("m", [leg(bank, "30.00"), leg(bank, "-30.00")])
    owed = tx("owed", pair(bank, "liabilities:tax", "40.00"))
    pay_tax = hold("p", pair("liabilities:tax", bank, "15.00"))
    chart = {"assets:allowance": {"type": "liability"}}
    allowance = tx("al", pair("expenses:bad", "assets:allowance", "10.00"))
    use = hold("u", pair("assets:allowance", "assets:receivable", "4.00"))
    rows += [
        steps("a hold that moves money within assets lowers assets", [paid, moved], ["assets", bank, "assets:savings"]),
        steps("a hold with both sides on one account", [paid, both], ["assets", bank]),
        steps("a hold on a credit-normal account", [owed, pay_tax], ["liabilities", "liabilities:tax", bank]),
        steps(
            "a contra account counts by the side of the account asked for",
            [allowance, use],
            ["assets", "assets:allowance", "assets:receivable"],
            chart=chart,
        ),
        steps(
            "currencies of holds come after those of the balance, in the order stored",
            [
                hold("h1", pair(card, bank, "1", "JPY")),
                hold("h2", pair(card, bank, "1.00", "USD")),
                paid,
                hold("h3", pair(card, bank, "1.00")),
                resolve("v", "voids", hold("h1", [])),
                tx("yen", pair(bank, sales, "7", "JPY")),
            ],
            ["assets", bank, card],
        ),
        steps("a hold finer than the balance", [paid, hold("h", pair(card, bank, "0.005"))], [bank, card]),
        steps("open holds in the order stored", [hold("b", part), hold("a", part), hold("c", part), resolve("v", "voids", hold("a", []))]),
    ]
    return rows


def floor_rows() -> list:
    bank, spare, sales = "assets:bank", "assets:spare", "income:sales"
    loan, due = "liabilities:loan", "liabilities:due"
    chart = {"assets": floored(), "assets:bank": floored(("-50.00", "EUR"), ("10.00", "USD"))}
    owing = {"liabilities": floored(), "liabilities:loan": floored(("-20.00", "EUR"), ("5", "JPY"))}
    paid = tx("paid", pair(bank, sales, "100.00"))
    dollars = tx("usd", pair(bank, sales, "30.00", "USD"))
    borrowed = tx("lent", pair("assets:cash", loan, "100.00"))
    rows = []

    def steps(description, posts, available, **more):
        more.setdefault("chart", chart)
        more.setdefault("balances", [(name, {}) for name in available])
        rows.append(row(description, posts, available=available, holds=[{}], **more))

    for normal, start, take, currency, at, shown in (
        ("debit", [paid], lambda i, a: tx(i, pair(sales, bank, a)), "EUR", "150.00", [bank]),
        ("debit", [dollars], lambda i, a: tx(i, pair(sales, bank, a, "USD")), "USD", "20.00", [bank]),
        ("credit", [borrowed], lambda i, a: tx(i, pair(loan, sales, a)), "EUR", "120.00", [loan]),
    ):
        step = Fraction("0.01")
        more = {"chart": chart if normal == "debit" else owing}
        for name, amount in (("above", Fraction(at) - step), ("at", Fraction(at)), ("below", Fraction(at) + step)):
            text = money(amount, currency, 2)["amount"]
            steps(f"a posting {name} the floor, {normal}-normal in {currency}", start + [take("t", text)], shown, **more)
            legs = take("h", text)["legs"]
            steps(f"a hold {name} the floor, {normal}-normal in {currency}", start + [hold("h", legs)], shown, **more)
    steps("a positive floor on a credit-normal account", [tx("y", pair("assets:cash", loan, "9", "JPY")), tx("t", pair(loan, sales, "4", "JPY"))], [loan], chart=owing)
    steps("one past a positive floor on a credit-normal account", [tx("y", pair("assets:cash", loan, "9", "JPY")), tx("t", pair(loan, sales, "5", "JPY"))], [loan], chart=owing)
    steps("a currency that is not listed is floored at zero", [paid, tx("t", pair(sales, bank, "0.001", "KWD"))], [bank])
    steps("an empty list floors at zero", [tx("t", pair(sales, spare, "0.01"))], [spare])
    steps("no floor on an account outside the prefixes", [tx("t", pair(sales, "expenses:rent", "5.00"))], ["expenses:rent"])
    steps("a finer floor than the amounts", [paid, tx("t", pair(sales, bank, "150.00"))], [bank], chart={"assets:bank": floored(("-49.999", "EUR"))})
    # below the floor already: it may be raised, or left, and not lowered
    low = [tx("y", pair(bank, sales, "3.00", "USD"))]
    steps("a raise of an account below its floor", low + [tx("t", pair(bank, sales, "1.00", "USD"))], [bank])
    steps("nothing net on an account below its floor", low + [tx("t", pair(bank, bank, "1.00", "USD"))], [bank])
    steps("a lowering of an account below its floor", low + [tx("t", pair(sales, bank, "0.01", "USD"))], [bank])
    steps("a hold of both sides below the floor", low + [hold("h", pair(bank, bank, "1.00", "USD"))], [bank])
    steps("a posting counts net", [paid, tx("t", [leg(bank, "-200.00"), leg(bank, "60.00"), leg(sales, "140.00")])], [bank])
    steps("a hold counts its lowering legs alone", [paid, hold("h", [leg(bank, "-200.00"), leg(bank, "60.00"), leg(sales, "140.00")])], [bank])
    steps("two lowering legs of a hold add up", [paid, hold("h", [leg(bank, "-80.00"), leg(bank, "-80.00"), leg(sales, "160.00")])], [bank])
    steps("two holds that together pass", [paid, hold("h", pair(sales, bank, "80.00")), hold("i", pair(sales, bank, "80.00"))], [bank])
    steps("a posting after a hold", [paid, hold("h", pair(sales, bank, "80.00")), tx("t", pair(sales, bank, "80.00"))], [bank])
    steps("a void frees what was held", [paid, hold("h", pair(sales, bank, "80.00")), resolve("v", "voids", paid | {"id": "h"}), tx("t", pair(sales, bank, "80.00"))], [bank])
    steps("the second account passes its floor", [paid, tx("t", pair(sales, bank, "1.00") + pair(sales, spare, "1.00"))], [bank, spare])
    steps("the second currency passes its floor", [paid, dollars, tx("t", pair(sales, bank, "1.00") + pair(sales, bank, "21.00", "USD"))], [bank])
    steps("money beneath an account can't be spent from it", [tx("y", pair("assets:bank:eur", sales, "100.00")), tx("t", pair(sales, "assets", "1.00"))], ["assets", "assets:bank:eur"])
    steps("money beneath an account can be spent where it is", [tx("y", pair("assets:bank:eur", sales, "100.00")), tx("t", pair(sales, "assets:bank:eur", "100.00"))], ["assets", "assets:bank:eur"])
    # inheritance: type and floor, separately
    steps("a floor on a default prefix keeps its type", [tx("t", pair(sales, "assets:x", "0.01"))], ["assets"], chart={"assets": floored()})
    steps("a deeper type keeps the shorter floor", [tx("t", pair("assets:bank:x", sales, "1.00"))], ["assets:bank:x"], chart={"assets": floored(), "assets:bank": {"type": "liability"}})
    steps("a deeper list replaces the shorter as a whole", [tx("t", pair(sales, "assets:bank:x", "0.01", "USD"))], ["assets:bank:x"], chart={"assets": floored(("-100.00", "USD")), "assets:bank": floored(("-100.00", "EUR"))})
    steps("a deeper empty list is zero everywhere", [tx("t", pair(sales, "assets:bank:x", "0.01"))], ["assets:bank:x"], chart={"assets": floored(("-100.00", "EUR")), "assets:bank": floored()})
    steps("a deeper entry without a floor keeps the shorter", [tx("t", pair(sales, "assets:bank:x", "100.00"))], ["assets:bank:x"], chart={"assets": floored(("-100.00", "EUR")), "assets:bank": {"type": "asset"}})
    # what skips floors
    held = hold("h", pair(sales, bank, "100.00"))
    steps("a capture is not asked", [paid, held, tx("t", pair(sales, bank, "50.00")), resolve("c", "captures", held, pair(sales, bank, "100.00"))], [bank], chart={"assets": floored()})
    steps("a reversal is not asked", [paid, tx("t", pair(sales, bank, "100.00")), undo("r", paid)], [bank])
    steps(
        "history is not asked, and counts",
        [tx("t", pair(sales, bank, "0.01")), tx("u", pair(bank, sales, "200.00")), tx("w", pair(sales, bank, "1.00"))],
        [bank],
        history=[tx("y", pair(sales, bank, "100.00")), hold("h", pair(sales, bank, "10.00"))],
    )
    steps("a retry is a duplicate though the floor is passed", [paid, tx("t", pair(sales, bank, "150.00")), tx("t", pair(sales, bank, "150.00"))], [bank])
    steps("a refused hold leaves nothing held", [paid, hold("h", pair(sales, bank, "151.00")), tx("t", pair(sales, bank, "150.00"))], [bank])
    # the order of checks
    steps("an account that is not typed comes before the floor", [tx("t", pair("cash", bank, "151.00"))], [bank])
    steps("follows comes before the floor", [resolve("v", "voids", paid), tx("t", pair(sales, bank, "151.00"), follows={"kind": "reverses", "id": "no"})], [bank])
    steps(
        "carried comes before the floor",
        [tx("t", pair(sales, bank, "151.00"))],
        [bank],
        expects={0: expecting(note("assets:receivable", "income:interest", "1/7"))},
    )
    seventh = note("assets:receivable", "income:interest", "1/7")
    steps(
        "an expectation that holds does not lift the floor",
        [paid, noted("n", [seventh]), tx("t", pair(sales, bank, "151.00")), tx("u", pair(sales, bank, "150.00"))],
        [bank],
        expects={2: expecting(seventh), 3: expecting(seventh)},
    )
    return rows


def random_held_row(rng: random.Random, number: int) -> dict:
    """Plain transactions, holds, captures in full and in part, voids, expiries and reversals on
    accounts with floors."""
    accounts = ["assets:bank", "assets:bank:eur", "assets:card", "assets:fee", "liabilities:due", "income:sales"]
    chart = {
        "assets:bank": floored(("-50.00", "EUR")),
        "assets:card": floored(),
        "liabilities:due": floored(("-10.00", "EUR"), ("2.00", "USD")),
    }
    if number % 3 == 0:
        chart["assets:fee"] = {"type": "liability"}
    if number % 4 == 0:
        chart["assets"] = floored(("-500.00", "USD"))
    model = Journal(chart)
    posts, clock = [], datetime.datetime(2026, 3, 1, 9)
    stamp = lambda moment: moment.strftime("%Y-%m-%dT%H:%M:%S.000Z")

    def legs():
        out = []
        for currency in rng.sample(["EUR", "USD"], rng.choice([1, 1, 2])):
            total = Fraction(0)
            for _ in range(rng.choice([1, 1, 2, 3])):
                value = Fraction(rng.choice([1, 2, 500, 1000, 2500, rng.randrange(1, 8000)]), 100)
                value *= rng.choice([1, -1])
                total += value
                out.append((rng.choice(accounts), currency, value))
            if total:
                out.append((rng.choice(accounts), currency, -total))
        return [leg(a, money(v, c, 2)["amount"], c) for a, c, v in out]

    for index in range(rng.randrange(8, 22)):
        clock += datetime.timedelta(minutes=rng.choice([0, 1, 30]))
        now = stamp(clock)
        more = {"recorded": now}
        identifier = f"t{index}"
        draw = rng.random()
        holds = [entry for entry in posts if "pending" in entry]
        posted = [entry for entry in posts if "pending" not in entry and entry["legs"]]
        if index < 2:
            data = tx(identifier, pair("assets:bank", "income:sales", "200.00") + pair("assets:card", "liabilities:due", "100.00", "USD"), **more)
        elif draw < 0.25:
            data = tx(identifier, legs(), **more)
        elif draw < 0.5 or not holds:
            expires = rng.choice([None, stamp(clock + datetime.timedelta(minutes=rng.choice([1, 30, 600])))])
            data = hold(identifier, legs(), expires, **more)
        elif draw < 0.8:
            # mostly an open hold, sometimes one already resolved
            open_ids = set(model.holds({}))
            pool = [entry for entry in holds if entry["id"] in open_ids] or holds
            of = rng.choice(pool if rng.random() < 0.85 else holds)
            kind = rng.choice(["captures", "captures", "captures", "voids", "expires"])
            taken = []
            if kind == "captures":
                part = rng.choice([1, 1, Fraction(1, 2), Fraction(1, 100)])
                if rng.random() < 0.1:
                    part = Fraction(101, 100)
                for item in of["legs"]:
                    value = Fraction(item["amount"]["amount"]) * part
                    currency = item["amount"]["currency"]
                    value = Fraction(int(value * 10000), 10000)
                    if value:
                        taken.append((item["account"], currency, value))
                for currency in ("EUR", "USD"):
                    rest = sum((v for _, c, v in taken if c == currency), Fraction(0))
                    if rest:  # truncation left a remainder: take it off the largest of that side
                        at = max(
                            (i for i, t in enumerate(taken) if t[1] == currency and (t[2] > 0) == (rest > 0)),
                            key=lambda i: abs(taken[i][2]),
                        )
                        a, c, v = taken[at]
                        taken[at] = (a, c, v - rest)
                taken = [leg(a, money(v, c, 4)["amount"], c) for a, c, v in taken if v]
                if not taken:
                    taken = of["legs"]
            data = resolve(identifier, kind, of, taken, **more)
        elif draw < 0.92 and posted:
            data = undo(identifier, rng.choice(posted), **more)
            data.pop("pending", None)
        else:
            data = dict(rng.choice(posts))
        attempt(model.post, data)
        posts.append(data)
    queried = ["assets", "assets:bank", "assets:card", "assets:fee", "liabilities", "liabilities:due", "income"]
    return row(
        f"random holds {number}",
        posts,
        [(name, {}) for name in queried],
        [{}],
        chart,
        available=queried,
        holds=[{}, {"recorded": posts[len(posts) // 2].get("recorded", NINE)}],
    )


def made(account, amount, currency="EUR", **metadata):
    """A leg that makes an output."""
    return leg(account, amount, currency) | {"output": {"metadata": metadata} if metadata else {}}


def used(account, amount, name, currency="EUR", **metadata):
    """A leg that spends the output `name`."""
    mark = {"id": name}
    if metadata:
        mark["metadata"] = metadata
    return leg(account, amount, currency) | {"spends": mark}


VOUCHERS = "liabilities:vouchers"
ANN, BEN = f"{VOUCHERS}:ann", f"{VOUCHERS}:ben"
WALLET = "assets:wallet"
OUTPUTS = {VOUCHERS: {"outputs": True}, WALLET: {"outputs": True}}


def issue(identifier, amounts=("50.00",), account=ANN, currency="EUR", metadata=None, **more):
    """Vouchers sold for cash: leg 0 is the cash, legs 1 on the outputs."""
    total = sum(Fraction(amount) for amount in amounts)
    text = money(total, currency, EXPONENT[currency])["amount"]
    legs = [leg("assets:bank", text, currency)]
    legs += [made(account, "-" + amount, currency, **(metadata or {})) for amount in amounts]
    return tx(identifier, legs, **more)


def redeem(identifier, inputs, change=None, goods=None, account=ANN, **more):
    """Spends `inputs`, pairs of id and amount, for goods and change."""
    total = sum(Fraction(amount) for _, amount in inputs)
    legs = [used(account, amount, name) for name, amount in inputs]
    if change is not None:
        legs.append(made(account, "-" + change))
    rest = total - Fraction(change or 0)
    if rest:
        legs.append(leg("income:sales", "-" + money(rest, "EUR", 2)["amount"]))
    return tx(identifier, legs, **more)


ASK = [(VOUCHERS,), (ANN,), ("liabilities",), (BEN,), (VOUCHERS, "USD")]


def output_row(description, posts, **extra):
    extra.setdefault("chart", OUTPUTS)
    extra.setdefault("unspent", ASK)
    return row(
        description,
        posts,
        balances=[(VOUCHERS, {}), (ANN, {})],
        trials=({},),
        available=[VOUCHERS, ANN],
        holds=[{}],
        **extra,
    )


def output_rows() -> list:
    sale = issue("i")
    two = issue("two", ("50.00", "20.00"))
    use = redeem("u", [("i:1", "50.00")], change="20.00")
    rows = []

    def add(description, posts, **extra):
        rows.append(output_row(description, posts, **extra))

    # the life of a voucher
    add("an output is listed, and spent for goods and change", [sale, use], provenance=["u:1", "i:1", "u:0"])
    add("an id with colons: the index follows the last", [issue("order:7:a"), redeem("u", [("order:7:a:1", "50.00")])])
    add("an index with a leading zero names nothing", [sale, redeem("u", [("i:01", "50.00")])])
    add("the index of an ordinary leg names nothing", [sale, redeem("u", [("i:0", "50.00")])])
    add("an index past the legs names nothing", [sale, redeem("u", [("i:2", "50.00")])])
    add("an id that is not stored", [redeem("u", [("i:1", "50.00")])])
    add("the second spend names nothing", [sale, redeem("u", [("i:1", "50.00"), ("i:9", "1.00")])])
    add("a spent output", [sale, use, redeem("v", [("i:1", "50.00")])])
    add("the second spend is of a spent output", [two, redeem("u", [("two:2", "20.00")]), redeem("v", [("two:1", "50.00"), ("two:2", "20.00")])])
    for name, legs in (
        ("less than the output", [used(ANN, "49.99", "i:1")]),
        ("more than the output", [used(ANN, "50.01", "i:1")]),
        ("another currency than the output", [used(ANN, "50.00", "i:1", "USD")]),
        ("the sign of the output", [used(ANN, "-50.00", "i:1")]),
        ("another account than the output", [used(BEN, "50.00", "i:1")]),
        ("metadata the output does not have", [used(ANN, "50.00", "i:1", note="x")]),
    ):
        amount, currency = legs[0]["amount"]["amount"], legs[0]["amount"]["currency"]
        other = amount[1:] if amount.startswith("-") else "-" + amount
        add(name, [sale, tx("u", legs + [leg("income:sales", other, currency)])])
    add("the scale of the amount is put aside", [sale, redeem("u", [("i:1", "50.000")])])
    kept = issue("m", metadata={"owner": "ann", "expires": "2027-12-31"})
    add("metadata repeated, in another order", [kept, tx("u", [used(ANN, "50.00", "m:1", expires="2027-12-31", owner="ann"), leg("income:sales", "-50.00")])])
    add("metadata of another value", [kept, tx("u", [used(ANN, "50.00", "m:1", expires="2027-12-31", owner="ben"), leg("income:sales", "-50.00")])])
    add("metadata left out", [kept, redeem("u", [("m:1", "50.00")])])
    add("metadata, one pair of two", [kept, tx("u", [used(ANN, "50.00", "m:1", owner="ann"), leg("income:sales", "-50.00")])])
    add("effective before the output", [issue("i", effective="2026-03-02"), redeem("u", [("i:1", "50.00")])])
    add("effective on the day of the output", [issue("i", effective="2026-03-02"), redeem("u", [("i:1", "50.00")], effective="2026-03-02")])
    add("the second spend is before its output", [sale, issue("j", effective="2026-03-03"), redeem("u", [("i:1", "50.00"), ("j:1", "50.00")], effective="2026-03-02")])

    # the leg
    plain = leg("income:sales", "-50.00")
    for name, faulty in (
        ("both an output and a spend", used(ANN, "50.00", "i:1") | {"output": {}}),
        ("a spend that is no object", leg(ANN, "50.00") | {"spends": "i:1"}),
        ("a spend with another field", leg(ANN, "50.00") | {"spends": {"id": "i:1", "cost": "1"}}),
        ("a spend without an id", leg(ANN, "50.00") | {"spends": {}}),
        ("a spend with an id that is no string", leg(ANN, "50.00") | {"spends": {"id": 1}}),
        ("a spend with an empty id", used(ANN, "50.00", "")),
        ("a spend with metadata that is no object", leg(ANN, "50.00") | {"spends": {"id": "i:1", "metadata": []}}),
        ("a spend with metadata that is no string", leg(ANN, "50.00") | {"spends": {"id": "i:1", "metadata": {"a": 1}}}),
        ("a leg with another field", used(ANN, "50.00", "i:1") | {"book": "1"}),
    ):
        add(name, [sale, tx("u", [plain, faulty])])
    for name, mark in (
        ("an output that is no object", True),
        ("an output with another field", {"id": "x"}),
        ("an output with metadata that is no string", {"metadata": {"a": None}}),
    ):
        add(name, [tx("u", [leg("assets:bank", "100.00"), made(ANN, "-50.00"), leg(ANN, "-50.00") | {"output": mark}])])
    add("an output with empty metadata is one without", [tx("i", [leg("assets:bank", "50.00"), leg(ANN, "-50.00") | {"output": {"metadata": {}}}]), redeem("u", [("i:1", "50.00")])])
    add("two legs spend one output", [sale, redeem("u", [("i:1", "50.00"), ("i:1", "50.00")])])

    # accounts
    add("an ordinary leg on an account of outputs", [move("p", "assets:bank", ANN)])
    add("the second leg is ordinary on an account of outputs", [tx("p", [made(ANN, "-50.00"), leg(BEN, "50.00")])])
    add("an output on an ordinary account", [tx("p", [leg("assets:bank", "50.00"), made("income:sales", "-50.00")])])
    add("a spend on an ordinary account", [tx("p", [used("assets:bank", "50.00", "i:1"), leg("income:sales", "-50.00")])])
    add("an output against the normal side of a liability", [tx("p", [made(ANN, "50.00"), leg("assets:bank", "-50.00")])])
    add("an output against the normal side of an asset", [tx("p", [made(WALLET, "-50.00"), leg("assets:bank", "50.00")])])
    add("an output of an asset", [tx("p", [made(WALLET, "50.00"), leg("assets:bank", "-50.00")]), tx("q", [used(WALLET, "-50.00", "p:0"), leg("assets:bank", "50.00")])], unspent=[(WALLET,), ("assets",)])
    add("outputs found by the longest prefix that says", [move("p", "assets:bank", BEN)], chart=OUTPUTS | {BEN: {"outputs": False}})
    add("a prefix below that says nothing keeps them", [move("p", "assets:bank", BEN)], chart=OUTPUTS | {BEN: {"type": "liability"}})
    add("an entry of outputs alone types nothing", [tx("p", [made("till", "1.00"), leg("assets:bank", "-1.00")])], chart={"till": {"outputs": True}}, unspent=[("till",)])
    one = note(ANN, "income:rounding", "1/7")
    add("a note on an account of outputs", [noted("n", [one])])
    add("a note to an account of outputs", [noted("n", [note("assets:bank", WALLET, "1/7")])])
    add("the second note is on an account of outputs", [noted("n", [note(*INTEREST, "1/7"), one])])
    add("an expectation may name an account of outputs", [move("p", "assets:bank", "income:sales")], expects={0: expecting(note(ANN, "income:rounding", "0/1"))})

    # idempotency
    retry = use | {"id": "u2"}
    add("a spend sent again under its key", [sale, use | {"key": "k"}, retry | {"key": "k"}])
    add("the key with another output spent", [two, redeem("u", [("two:1", "50.00")], key="k"), redeem("v", [("two:2", "50.00")], key="k")])
    add("the key with an output where there was none", [move("p", "assets:bank", "income:sales", key="k"), tx("q", [leg("assets:bank", "100.00"), made("income:sales", "-100.00")], key="k")])
    add("the key with other metadata of an output", [issue("i", metadata={"a": "1"}, key="k"), issue("j", metadata={"a": "2"}, key="k")])
    add("the key with the metadata in another order", [issue("i", metadata={"a": "1", "b": "2"}, key="k"), issue("j", metadata={"b": "2", "a": "1"}, key="k")])

    # holds
    held = hold("h", [used(ANN, "50.00", "i:1"), made(ANN, "-20.00"), leg("income:sales", "-30.00")])
    capture = resolve("c", "captures", held, held["legs"])
    void = resolve("v", "voids", held)
    add("a hold locks what it spends, and makes nothing", [sale, held, redeem("u", [("h:1", "20.00")])])
    add("what a hold locks cannot be spent", [sale, held, redeem("u", [("i:1", "50.00")])])
    add("a second hold of one output", [sale, held, hold("g", held["legs"])])
    add("a capture spends its own lock and makes the output", [sale, held, capture, redeem("u", [("c:1", "20.00")])], provenance=["c:1"])
    add("a captured output stays spent", [sale, held, capture, redeem("u", [("i:1", "50.00")])])
    add("a void releases, in the old place", [two, hold("h", [used(ANN, "50.00", "two:1"), leg("income:sales", "-50.00")]), issue("j"), resolve("v", "voids", hold("h", [])), redeem("u", [("two:1", "50.00")])])
    add("an expiry releases", [sale, hold("h", held["legs"], expires=TEN), resolve("x", "expires", held, recorded=NOON), redeem("u", [("i:1", "50.00")], recorded=NOON)])
    add("a hold of an output that is spent", [sale, use, held])
    add("a hold on an ordinary account of outputs", [hold("h", pair("assets:bank", ANN, "1.00"))])
    for name, legs in (
        ("a capture of a part of an issued output", [leg("assets:bank", "49.00"), made(ANN, "-49.00")]),
        ("a capture with the legs in another order", None),
        ("a capture with other metadata", [leg("assets:bank", "50.00"), made(ANN, "-50.00", a="1")]),
        ("a capture that leaves a leg out", [leg("assets:bank", "50.00"), made(ANN, "-25.00"), made(ANN, "-25.00")]),
    ):
        pending = hold("h", issue("h")["legs"])
        add(name, [pending, resolve("c", "captures", pending, legs or pending["legs"][::-1])])
    pending = hold("h", issue("h")["legs"])
    add("an issue held and captured", [pending, redeem("u", [("h:1", "50.00")]), resolve("c", "captures", pending, pending["legs"]), redeem("w", [("c:1", "50.00")])], provenance=["h:1", "c:1"])
    add("a capture with notes of its own", [sale, held, capture | {"residuals": [note(*INTEREST, "1/7")]}])

    # reversal
    back = undo("b", use)
    again = undo("bb", back)
    add("a reversal of a spend", [sale, use, back, redeem("v", [("b:0", "50.00")])], provenance=["b:0", "v:1"])
    add("a reversal of a spend whose change is spent", [sale, use, redeem("v", [("u:1", "20.00")]), back])
    add("a reversal of a spend whose change is held", [sale, use, hold("h", [used(ANN, "20.00", "u:1"), leg("income:sales", "-20.00")]), back])
    add("a reversal of an issue", [sale, undo("b", sale)])
    add("a reversal of an issue whose output is spent", [sale, use, undo("b", sale)])
    add("a reversal of an issue whose second output is held", [two, hold("h", [used(ANN, "20.00", "two:2"), leg("income:sales", "-20.00")]), undo("b", two)])
    add("once a spend is reversed the issue cannot be", [sale, use, back, undo("x", sale)])
    add("the restored output is spent instead", [sale, use, back, redeem("v", [("b:0", "50.00")], goods="50.00")])
    add("a reversal of the reversal", [sale, use, back, again, redeem("v", [("bb:1", "20.00")])])
    add("a reversal effective before the spend it undoes", [issue("i"), redeem("u", [("i:1", "50.00")], effective="2026-03-02"), undo("b", redeem("u", [("i:1", "50.00")]))])
    for name, second in (
        ("a reversal that spends another output", used(ANN, "20.00", "u:0")),
        ("a reversal that spends with metadata of its own", used(ANN, "20.00", "u:1", a="1")),
    ):
        add(name, [sale, use, back | {"legs": [back["legs"][0], second, *back["legs"][2:]]}])
    add("a reversal that restores other metadata", [kept, redeem("u", []) | {"legs": [used(ANN, "50.00", "m:1", expires="2027-12-31", owner="ann"), leg("income:sales", "-50.00")]}, tx("b", [made(ANN, "-50.00", owner="ann"), leg("income:sales", "50.00")], follows={"kind": "reverses", "id": "u"})])
    add("the second spend is of a locked output", [two, hold("h", [used(ANN, "20.00", "two:2"), leg("income:sales", "-20.00")]), redeem("v", [("two:1", "50.00"), ("two:2", "20.00")])])

    with_note = issue("m", metadata={"owner": "ann"})
    add("a reversal of an issue repeats its metadata", [with_note, undo("b", with_note)])
    spent_note = tx("u", [used(ANN, "50.00", "m:1", owner="ann"), leg("income:sales", "-50.00")])
    add("a reversal of a spend restores the metadata", [with_note, spent_note, undo("b", spent_note)])
    add("a currency that is not known", [sale], unspent=[(VOUCHERS, "XQZ"), (VOUCHERS, "EUR")])

    # the order of checks
    add("account before output", [sale, tx("u", [used(ANN, "50.00", "no:1"), leg(BEN, "-50.00")])])
    add("follows before output", [sale, redeem("u", [("no:1", "50.00")], follows={"kind": "reverses", "id": "i"})])
    add("output before carried", [sale, redeem("u", [("no:1", "50.00")])], expects={1: expecting(note(*INTEREST, "1/7"))})
    add("output before the floor", [sale, redeem("u", [("no:1", "50.00")])], chart=OUTPUTS | {VOUCHERS: {"outputs": True, "floor": floored(("1", "EUR"))["floor"]}})
    add("recorded before output", [sale, redeem("u", [("no:1", "50.00")], recorded="2026-01-01T00:00:00.000Z")])

    # floors on outputs
    keep = OUTPUTS | {VOUCHERS: {"outputs": True, "floor": floored(("20.00", "EUR"))["floor"]}}
    add("a floor keeps a minimum of outputs", [two, redeem("u", [("two:1", "50.00")], change="0.01"), redeem("v", [("two:2", "20.00")])], chart=keep)
    add("a floor asks a hold that locks too much", [two, hold("h", [used(ANN, "50.00", "two:1"), made(ANN, "-45.00"), leg("income:sales", "-5.00")]), hold("g", [used(ANN, "20.00", "two:2"), leg("income:sales", "-20.00")])], chart=keep)
    return rows


def random_output_row(rng: random.Random, number: int) -> dict:
    """Issues, spends, holds, captures, voids and reversals, guided by what a model says is there."""
    accounts = (ANN, BEN, WALLET)
    journal = Journal(OUTPUTS)
    posts, day_of = [], 1
    for step in range(rng.randrange(6, 16)):
        identifier = f"t{step}"
        day_of += rng.random() < 0.25
        effective = f"2026-03-{day_of - (rng.random() < 0.08):02d}" if day_of > 1 else "2026-03-01"
        choice = rng.random()
        opened = journal.open_holds({})
        live = [r for r in journal.outputs.values() if r["spentBy"] is None and r["lockedBy"] is None]
        if choice < 0.3 or not journal.outputs:
            account = rng.choice(accounts)
            amounts = [f"{rng.randrange(1, 60)}.00" for _ in range(rng.randrange(1, 4))]
            sign = "" if account == WALLET else "-"
            total = sum(Fraction(a) for a in amounts)
            cash = money(total, "EUR", 2)["amount"]
            legs = [leg("assets:bank", cash if sign else "-" + cash)]
            legs += [made(account, sign + a) for a in amounts]
            data = tx(identifier, legs, effective=effective)
            if rng.random() < 0.2:
                data["pending"] = {}
        elif choice < 0.65:
            # mostly what can be spent, sometimes anything ever made
            pool = live if live and rng.random() < 0.85 else list(journal.outputs.values())
            account = rng.choice(pool)["account"]
            mine = [r for r in pool if r["account"] == account]
            chosen = rng.sample(mine, rng.randrange(1, min(3, len(mine)) + 1))
            legs = [used(account, money(-r["value"], "EUR", 2)["amount"], r["id"]) for r in chosen]
            total = sum(r["value"] for r in chosen)
            change = Fraction(rng.randrange(0, int(abs(total)))) * (1 if total > 0 else -1)
            if change:
                legs.append(made(account, money(change, "EUR", 2)["amount"]))
            legs.append(leg("expenses:goods", money(total - change, "EUR", 2)["amount"]))
            data = tx(identifier, legs, effective=effective)
            if rng.random() < 0.3:
                data["pending"] = {}
        elif choice < 0.8 and opened:
            held = rng.choice(opened)
            source = next(p for p in posts if p["id"] == held["id"])
            if rng.random() < 0.6:
                data = resolve(identifier, "captures", source, source["legs"], effective=effective)
            else:
                data = resolve(identifier, "voids", source, effective=effective)
        else:
            done = [p for p in posts if "pending" not in p and p["legs"]]
            if not done:
                continue
            data = undo(identifier, rng.choice(done[-4:]), effective=effective)
        posts.append(data)
        attempt(journal.post, data)
        check_invariants(journal)
    asked = [(account,) for account in accounts] + [("liabilities",), ("assets",)]
    names = list(journal.outputs)
    return row(
        f"random outputs {number}",
        posts,
        balances=[(account, {}) for account in accounts],
        trials=({}, {"effective": "2026-03-03"}),
        chart=OUTPUTS,
        available=list(accounts),
        holds=[{}],
        unspent=asked,
        provenance=rng.sample(names, min(3, len(names))),
    )


def check_invariants(journal: "Journal") -> None:
    """What the design says holds of every journal, checked on the model itself."""
    spent = [mark[1] for entry in journal.stored if entry["pending"] is None for _, mark in spends(entry)]
    assert len(spent) == len(set(spent)), "an output spent twice"
    dates = sorted({entry["effective"] for entry in journal.stored})
    for account in (ANN, BEN, WALLET):
        for upto in dates:
            for amount in journal.balance(account, {"effective": upto}):
                assert not amount["amount"].startswith("-"), (account, upto, amount)
        total = lambda records: sum((r["value"] for r in records), Fraction(0))
        mine = [r for r in journal.outputs.values() if r["account"] == account and r["spentBy"] is None]
        sign = sign_of(journal.chart, account)
        read = lambda bag: sum((Fraction(amount["amount"]) for amount in bag), Fraction(0))
        assert read(journal.balance(account, {})) == sign * total(mine), account
        assert read(journal.available(account)) == sign * total(r for r in mine if r["lockedBy"] is None), account


# --- selection ------------------------------------------------------------------------------------


def coin(name, amount, currency="EUR", account=WALLET):
    return {"id": name, "account": account, "amount": {"amount": amount, "currency": currency}, "effective": "2026-03-01"}


def coins(*amounts):
    return [coin(f"c:{n}", amount) for n, amount in enumerate(amounts)]


def chosen_from(unspent, target) -> tuple:
    """The list and the target, checked as select() and selectExact() check them."""
    if not isinstance(unspent, list):
        raise Refused("type")
    records = [read_output(item) for item in unspent]
    currency, value = read_money(target)
    if value <= 0:
        raise Refused("range")
    if len({record["value"] > 0 for record in records}) > 1:
        raise Refused("range")
    if len({record["id"] for record in records}) != len(records):
        raise Refused("range")
    if any(record["currency"] != currency for record in records):
        raise Refused("type")  # a CurrencyMismatchError, which is a TypeError
    scale = max(EXPONENT[currency], len(target["amount"].partition(".")[2]))
    return records, currency, value, scale


def select(unspent, target, strategy):
    records, currency, goal, scale = chosen_from(unspent, target)
    if not isinstance(strategy, str):
        raise Refused("type")
    if strategy not in ("inOrder", "largestFirst"):
        raise Refused("range")
    order = records if strategy == "inOrder" else sorted(records, key=lambda r: -abs(r["value"]))
    total, taken = Fraction(0), []
    for record in order:
        taken.append(record["id"])
        total += abs(record["value"])
        scale = max(scale, record["scale"])
        if total >= goal:
            return {"inputs": taken, "change": money(total - goal, currency, scale)}
    return None


def search(values: list, goal: Fraction, limit: int) -> tuple:
    """The positions taken from `values`, largest first, or None; whether that is certain; and the
    steps used."""
    rest = [Fraction(0)] * (len(values) + 1)
    for position in range(len(values) - 1, -1, -1):
        rest[position] = rest[position + 1] + values[position]
    # where each run of equal values ends
    after = [len(values)] * len(values)
    for position in range(len(values) - 2, -1, -1):
        after[position] = after[position + 1] if values[position + 1] == values[position] else position + 1
    taken, position, total, steps = [], 0, Fraction(0), 0
    while total != goal:
        if total + rest[position] < goal:
            if not taken:
                return None, True, steps
            last = taken.pop()
            total -= values[last]
            position = after[last]
            continue
        if steps == limit:
            return None, False, steps
        steps += 1
        if total + values[position] <= goal:
            taken.append(position)
            total += values[position]
            position += 1
        else:
            # none of this value fits
            position = after[position]
    return taken, True, steps


def select_exact(unspent, target, limit=100_000) -> dict:
    records, _, goal, _ = chosen_from(unspent, target)
    if isinstance(limit, bool) or not isinstance(limit, (int, float)):
        raise Refused("type")
    if limit != int(limit) or not 0 < limit <= 2**53 - 1:
        raise Refused("range")
    order = sorted(range(len(records)), key=lambda n: -abs(records[n]["value"]))
    taken, finished, _ = search([abs(records[n]["value"]) for n in order], goal, limit)
    if taken is None:
        return {"finished": finished}
    return {"inputs": [records[n]["id"] for n in sorted(order[i] for i in taken)], "finished": True}


def select_row(description, unspent, target, strategy) -> dict:
    result = attempt(select, unspent, target, strategy)
    return {"description": description, "unspent": unspent, "target": target, "strategy": strategy, "result": result}


def exact_row(description, unspent, target, *limit) -> dict:
    out = {"description": description, "unspent": unspent, "target": target}
    if limit:
        out["limit"] = limit[0]
    out["result"] = attempt(select_exact, unspent, target, *limit)
    return out


def eur(amount):
    return {"amount": amount, "currency": "EUR"}


def selection_faults() -> list:
    """What both refuse, one fault each, in the second output where there is a list."""
    good = coin("a", "5.00")
    return [
        ("a target of zero", [good], eur("0.00")),
        ("a target below zero", [good], eur("-1.00")),
        ("outputs of both signs", [good, coin("b", "-1.00")], eur("1.00")),
        ("one id twice", [good, coin("a", "1.00")], eur("1.00")),
        ("the second output in another currency", [good, coin("b", "1.00", "USD")], eur("1.00")),
        ("a target in another currency", [good], {"amount": "1.00", "currency": "USD"}),
        ("an output of zero", [good, coin("b", "0.00")], eur("1.00")),
        ("an output with another field", [good, coin("b", "1.00") | {"spent": True}], eur("1.00")),
        ("an output without an account", [good, without(coin("b", "1.00"), "account")], eur("1.00")),
        ("an output that is no object", [good, "b"], eur("1.00")),
        ("outputs that are no list", {}, eur("1.00")),
    ]


def select_rows() -> list:
    four = coins("5.00", "20.00", "10.00", "20.00")
    rows = []
    for strategy in ("inOrder", "largestFirst"):
        for name, unspent, target in (
            ("the first is enough", four, eur("4.00")),
            ("several, with change", four, eur("26.00")),
            ("several, without change", four, eur("25.00")),
            ("all of them", four, eur("55.00")),
            ("a cent too few", four, eur("55.01")),
            ("nothing to take from", [], eur("1.00")),
            ("outputs that are credits", coins("-5.00", "-20.00", "-10.00"), eur("12.00")),
            ("a finer output sets the scale of the change", coins("5.000", "1.00"), eur("2.00")),
            ("a finer output that is not taken does not", coins("5.00", "1.000"), eur("2.00")),
            ("a finer target sets it too", coins("5.00"), eur("2.000")),
        ):
            rows.append(select_row(f"{strategy}: {name}", unspent, target, strategy))
    rows += [select_row(name, unspent, target, "inOrder") for name, unspent, target in selection_faults()]
    rows += [
        select_row("a strategy that is not known", four, eur("1.00"), "oldestFirst"),
        select_row("a strategy that is no string", four, eur("1.00"), 1),
    ]
    rng = random.Random(SEED + 400)
    for number in range(60):
        sign = "-" if number % 2 else ""
        unspent = coins(*(f"{sign}{rng.randrange(1, 9)}.00" for _ in range(rng.randrange(1, 8))))
        rows.append(select_row(f"random {number}", unspent, eur(f"{rng.randrange(1, 25)}.00"), rng.choice(("inOrder", "largestFirst"))))
    return rows


def exact_rows() -> list:
    four = coins("5.00", "20.00", "10.00", "20.00")
    rows = [
        exact_row("one output is the target", four, eur("10.00")),
        exact_row("inputs are in the order given", four, eur("35.00")),
        exact_row("ties are taken as given", four, eur("20.00")),
        exact_row("no set is the target", four, eur("22.00")),
        exact_row("more than all of them: no step is needed", four, eur("56.00"), 1),
        exact_row("nothing to search", [], eur("1.00")),
        exact_row("outputs that are credits", coins("-5.00", "-20.00"), eur("25.00")),
        exact_row("the first choice has to be undone", coins("8.00", "5.00", "5.00", "1.00"), eur("10.00")),
        exact_row("equal values are passed over on the way back", coins("5.00", "5.00", "5.00", "3.00", "3.00"), eur("11.00"), 6),
        exact_row("a fraction of a cent no output has", coins("2.00", "1.00"), eur("1.005")),
    ]
    # a run that doesn't fit is one step: with each limit, what one look at each would not give
    for name, unspent, target, steps in (
        ("a run too large before the one that fits", coins("40.00", "40.00", "40.00", "40.00", "40.00", "10.00"), "10.00", 2),
        ("a run too large after one is taken", coins("75.00", "40.00", "40.00", "40.00", "40.00", "25.00"), "100.00", 3),
    ):
        rows.append(exact_row(f"{name}: just enough steps", unspent, eur(target), steps))
        rows.append(exact_row(f"{name}: one step too few", unspent, eur(target), steps - 1))
    rows += [exact_row(name, unspent, target) for name, unspent, target in selection_faults()]
    for name, limit in (
        ("a limit of zero", 0),
        ("a limit below zero", -1),
        ("a limit that is no whole number", 1.5),
        ("a limit past the safe integers", 2**53),
        ("a limit that is a string", "3"),
        ("a limit that is null", None),
    ):
        rows.append(exact_row(name, four, eur("10.00"), limit))
    # each search, with the steps it needs and one fewer
    searched = [(f"equal outputs, {name}", ["2.00"] * 12, target) for name, target in (("found", "12.00"), ("none", "11.00"))]
    rng = random.Random(SEED + 500)
    for number in range(70):
        values = [f"{rng.randrange(1, 40)}.00" for _ in range(rng.randrange(1, 11))]
        if number % 2:
            target = money(sum(Fraction(v) for v in rng.sample(values, rng.randrange(1, len(values) + 1))), "EUR", 2)["amount"]
        else:
            target = f"{rng.randrange(1, 120)}.00"
        searched.append((f"random {number}", values, target))
    for name, values, target in searched:
        unspent = coins(*values)
        ordered = sorted((Fraction(v) for v in values), reverse=True)
        taken, finished, steps = search(ordered, Fraction(target), 10**9)
        # against every subset
        reachable = {Fraction(0)}
        for value in ordered:
            reachable |= {one + value for one in reachable}
        assert finished and (taken is not None) == (Fraction(target) in reachable), name
        rows.append(exact_row(name, unspent, eur(target)))
        if steps:
            rows.append(exact_row(f"{name}: with just the steps it needs", unspent, eur(target), steps))
        if steps > 1:
            rows.append(exact_row(f"{name}: with one step fewer", unspent, eur(target), steps - 1))
    return rows


def build_select() -> str:
    return file_text(
        "ledger",
        "select",
        "Choosing outputs to spend: the two strategies, and the search for an exact set.",
        provenance(),
        [
            {"op": "ledger.select", "description": "One case per row.", "rows": select_rows()},
            {"op": "ledger.selectExact", "description": "One case per row.", "rows": exact_rows()},
        ],
    )


def build_exchange() -> str:
    rng = random.Random(SEED + 70)
    return file_text(
        "ledger",
        "exchange",
        "Converting an amount through a trading account: the transaction, or the refusal.",
        provenance(),
        [
            {"op": "ledger.exchange", "description": "One case per row.", "rows": exchange_rows()},
            {
                "op": "ledger.exchange",
                "description": "Random amounts, rates and modes.",
                "rows": [exchange_row(f"random {n}", random_fx(rng, f"r{n}")) for n in range(150)],
            },
        ],
    )


def build_settle() -> str:
    return file_text(
        "ledger",
        "settle",
        "Settling a carried amount: the transaction and the expectation, or nothing.",
        provenance(),
        [{"op": "ledger.settle", "description": "One case per row.", "rows": settle_rows()}],
    )


def noted_commit_rows(commit, held) -> list:
    on, account = INTEREST
    plain = move("p", "assets:bank", "income:sales", key="kp")
    one = note(on, account, "1/7")
    day = noted("d", [one], key="kd")
    back = undo("b", day, key="kb")
    again = undo("c", day, key="kc")
    seven = note(on, account, "1/7")
    none = note(*TAX, "0/1")
    wants = expecting(seven, none)
    sums = [seven, none]
    able = ["residuals"]

    def notes(**found):
        return held(supports=able, **found)

    return [
        commit("notes, to a store that lists them", day, notes()),
        commit("notes, to a store that lists nothing", day, held()),
        commit("notes, to a store with an empty list", day, held(supports=[])),
        commit("legs alone, to a store that lists notes", plain, notes()),
        commit("legs alone, to a store with an empty list", plain, held(supports=[])),
        commit("an expectation, to a store that lists nothing", plain, held(carried=[none]), expect=expecting(none)),
        commit("an expectation of nothing, to such a store", plain, held(), expect={"carried": []}),
        commit("a feature that is not known", plain, held(supports=["outputs"])),
        commit("a second feature that is not known", day, held(supports=["residuals", "lots"])),
        commit("a feature misspelt", plain, held(supports=["residual"])),
        commit("a feature listed twice", day, held(supports=["residuals", "residuals"])),
        commit("supports that is no list", plain, held(supports="residuals")),
        commit("supports that is null", plain, held(supports=None)),
        commit("a feature that is no string", day, held(supports=["residuals", 6])),
        commit("a found byKey with notes, not listed", plain, held(byKey=plain | {"id": "q", "residuals": [one]})),
        commit("a found byId with notes, not listed", plain, held(byId=plain | {"residuals": [one], "key": "other"})),
        commit("a found target with notes, not listed", undo("b", plain) | {"follows": {"kind": "reverses", "id": "d"}}, held(target=day)),
        commit(
            "a found targetFollowedBy with notes, not listed",
            undo("c", plain, key="kc"),
            held(target=plain, targetFollowedBy=undo("b", plain, key="kb") | {"residuals": [one]}),
        ),
        commit("not listed, before a conflict", day | {"effective": "2026-03-02"}, held(byKey=day, byId=day)),
        commit("not listed, before recorded", day | {"recorded": "2026-01-01T00:00:00.000Z"}, held()),
        commit("a retry with notes", day, notes(byKey=day, byId=day)),
        commit("the key with other notes", day | {"residuals": [note(on, account, "1/8")]}, notes(byKey=day, byId=day)),
        commit("a note whose on the chart does not type", noted("n", [note("cash", account, "1/7")]), notes()),
        commit("a second note whose account it does not type", noted("n", [one, note(on, "rounding", "1/7")]), notes()),
        commit("a reversal of notes alone", back, notes(target=day)),
        commit("a reversal that keeps the sign", back | {"residuals": [one]}, notes(target=day)),
        commit("a second reversal of notes", again, notes(target=day, targetFollowedBy=back)),
        commit("what is expected is carried", day, notes(carried=sums), expect=wants),
        commit("carried in another order", day, notes(carried=sums[::-1]), expect=wants),
        commit("carried in other terms", day, notes(carried=[note(on, account, "2/14"), none]), expect=wants),
        commit("the first differs", day, notes(carried=[note(on, account, "1/8"), none]), expect=wants),
        commit("the second differs", day, notes(carried=[seven, note(*TAX, "1/7")]), expect=wants),
        commit("an expectation with legs alone", plain, notes(carried=sums), expect=wants),
        commit("nothing expected and an empty list", plain, notes(carried=[])),
        commit("carried though nothing is expected", plain, notes(carried=[none])),
        commit("no carried though something is expected", day, notes(), expect=wants),
        commit("the second expected is not loaded", day, notes(carried=[seven]), expect=wants),
        commit("one is loaded that was not asked for", day, notes(carried=sums), expect=expecting(seven)),
        commit("one is loaded twice", day, notes(carried=[seven, none, seven]), expect=wants),
        commit("another pair is loaded", day, notes(carried=[seven, note(account, on, "0/1")]), expect=wants),
        commit("another currency is loaded", day, notes(carried=[seven, note(*TAX, "0/1", "USD")]), expect=wants),
        commit("a carried amount that is none", day, notes(carried=[seven, note(*TAX, "0")]), expect=wants),
        commit("carried that is no list", plain, notes(carried={})),
        commit("a retry loads what is expected too", day, notes(byKey=day, byId=day), expect=wants),
        commit("a retry is a duplicate although what is carried differs", day, notes(byKey=day, byId=day, carried=[note(on, account, "2/7"), none]), expect=wants),
        commit("a missing carried before a conflict", day | {"effective": "2026-03-02"}, notes(byKey=day, byId=day), expect=wants),
        commit("recorded before carried", day | {"recorded": "2026-01-01T00:00:00.000Z"}, notes(carried=[note(on, account, "2/7"), none]), expect=wants),
        commit("an expected account the chart does not type", plain, notes(carried=[note("cash", account, "0/1")]), expect=expecting(note("cash", account, "0/1"))),
        commit("accounts before carried", noted("n", [note("cash", account, "1/7")]), notes(carried=[note(on, account, "1/1")]), expect=expecting(seven)),
        commit("follows before carried", again, notes(target=day, targetFollowedBy=back, carried=[note(on, account, "1/1")]), expect=expecting(seven)),
        commit("two expectations of one pair", day, notes(carried=[seven]), expect=expecting(seven, seven)),
    ]


def rated_commit_rows(commit, held) -> list:
    plain = move("p", "assets:bank", "income:sales", key="kp")
    made = exchange(fx("d", key="kd"))
    both = ["residuals", "rates"]
    bare = booked("r", [EUR_USD], key="kr")
    rated = lambda data: data | {"rates": [EUR_USD]}
    follows = {"follows": {"kind": "reverses", "id": "d"}}

    def lists(**found):
        return held(supports=["rates"], **found)

    return [
        commit("rates, to a store that lists them", bare, lists()),
        commit("rates, to a store that lists nothing", bare, held()),
        commit("rates, to a store that lists only residuals", bare, held(supports=["residuals"])),
        commit("an exchange with a remainder, to a store that lists both", made, held(supports=both)),
        commit("an exchange with a remainder, to a store that lists only rates", made, lists()),
        commit("an exchange with a remainder, to a store that lists only residuals", made, held(supports=["residuals"])),
        commit("legs alone, to a store that lists rates", plain, lists()),
        commit("a found byKey with rates, not listed", plain, held(byKey=rated(plain) | {"id": "q"})),
        commit("a found byId with rates, not listed", plain, held(byId=rated(plain) | {"key": "other"})),
        commit("a found target with rates, not listed", undo("b", plain) | follows, held(target=rated(plain) | {"id": "d", "key": "kd"})),
        commit("rates not listed, before a conflict", bare | {"effective": "2026-03-02"}, held(byKey=bare, byId=bare)),
        commit("a retry with rates", bare, lists(byKey=bare, byId=bare)),
        commit("the key with another rate", booked("r", [EUR_USD | {"rate": "1.0838"}], key="kr"), lists(byKey=bare, byId=bare)),
        commit("a reversal of a transaction with rates", undo("b", bare), lists(target=bare)),
        commit("a feature listed twice and both", made, held(supports=both + ["rates"])),
    ]


def held_commit_rows(commit, held) -> list:
    bank, sales = "assets:bank", "income:sales"
    plain = move("p", bank, sales, key="kp")
    lower = move("t", sales, bank, key="kt", amount="30.00")
    holding = hold("h", pair(sales, bank, "30.00"), expires=TEN, key="kh")
    raising = move("u", bank, sales, key="ku")
    void = resolve("v", "voids", holding, key="kv")
    capture = resolve("c", "captures", holding, pair(sales, bank, "25.00"), key="kc")
    expiry = resolve("x", "expires", holding, key="kx", recorded=NOON)
    back = undo("b", capture, key="kb")
    chart = {"assets": floored()}
    both = ["pending", "floors"]

    def able(features=("pending",), **found):
        return held(supports=list(features), **found)

    def standing(amount, account=bank, currency="EUR"):
        return {"account": account, "amount": {"amount": amount, "currency": currency}}

    def floors(*available, **found):
        return held(supports=both, available=list(available), **found)

    rows = [
        commit("a hold, to a store that lists pending", holding, able()),
        commit("a hold, to a store that lists nothing", holding, held()),
        commit("a void, to a store that lists pending", void, able(target=holding)),
        commit("a void, to a store that lists nothing", void, held()),
        commit("a capture, to a store that lists nothing", capture, held()),
        commit("an expiry, to a store that lists nothing", expiry, held(lastRecorded=NOON)),
        commit("a found byKey that is a hold, not listed", plain, held(byKey=holding | {"key": "kp"})),
        commit("a found byId that is a hold, not listed", plain, held(byId=holding | {"id": "p"})),
        commit("a found target that is a hold, not listed", undo("b2", plain) | {"follows": {"kind": "reverses", "id": "h"}}, held(target=holding)),
        commit("a found target that is a hold, listed", undo("b2", plain) | {"follows": {"kind": "reverses", "id": "h"}}, able(target=holding)),
        commit(
            "a found targetFollowedBy that is a void, not listed",
            undo("b3", plain),
            held(target=plain, targetFollowedBy=resolve("v3", "voids", plain)),
        ),
        commit(
            "a found targetFollowedBy that is a void, listed",
            undo("b3", plain),
            able(target=plain, targetFollowedBy=resolve("v3", "voids", plain)),
        ),
        commit("a reversal of a capture has the capture in found", back, held(target=capture)),
        commit("a reversal of a capture, listed", back, able(target=capture)),
        commit("pending not listed, before a conflict", holding | {"effective": "2026-03-02"}, held(byKey=holding, byId=holding)),
        commit("a capture of a resolved hold", capture, able(target=holding, targetFollowedBy=void)),
        commit("a void of a captured hold", void, able(target=holding, targetFollowedBy=capture)),
        commit("a retry of a capture", capture, able(byKey=capture, byId=capture)),
        commit("floors, to a store that lists nothing", raising, held(), chart),
        commit("floors, to a store that lists them", raising, able(["floors"]), chart),
        commit("an empty floor list asks for floors too", raising, held(), {"shop": floored()}),
        commit("a chart without floors asks for none", raising, held(), {"shop": {"type": "asset"}}),
        commit("floors not listed, before a conflict", lower | {"effective": "2026-03-02"}, held(byKey=lower, byId=lower, available=[standing("0.00")]), chart),
        commit("available above what is taken", lower, floors(standing("30.01")), chart),
        commit("available that is all taken", lower, floors(standing("30.00")), chart),
        commit("available below what is taken", lower, floors(standing("29.99")), chart),
        commit("a hold on too little", holding, floors(standing("29.99")), chart),
        commit("a hold on enough", holding, floors(standing("30.00")), chart),
        commit("available of zero", lower, floors(standing("0")), chart),
        commit("available is missing", lower, floors(), chart),
        commit("available is left out", lower, able(both), chart),
        commit("available is missing for a retry too", lower, floors(byKey=lower, byId=lower), chart),
        commit("a retry below the floor", lower, floors(standing("0.00"), byKey=lower, byId=lower), chart),
        commit("available for a pair that needs none", lower, floors(standing("30.00"), standing("-5.00", sales)), chart),
        commit("available for a raise is ignored", raising, floors(standing("-500.00")), chart),
        commit("available of another account", lower, floors(standing("30.00"), standing("1.00", "assets:other")), chart),
        commit("available of another currency", lower, floors(standing("30.00"), standing("1.00", currency="USD")), chart),
        commit("available twice", lower, floors(standing("30.00"), standing("30.00")), chart),
        commit("available of the parent is another account", lower, floors(standing("30.00", "assets")), chart),
        commit("available with no floors in the chart", lower, able(both, available=[standing("0.00")])),
        commit("available that is no list", lower, held(supports=both, available={}), chart),
        commit("available without an amount", lower, floors({"account": bank}), chart),
        commit("available with another field", lower, floors(standing("30.00") | {"at": NINE}), chart),
        commit("available of an account that is no name", lower, floors(standing("30.00", "assets:")), chart),
        commit("a capture needs no available", capture, floors(target=holding), chart),
        commit("a void needs no available", void, floors(target=holding), chart),
        commit("a reversal needs no available", undo("b4", raising), floors(target=raising), chart),
        commit("follows comes before the floor", lower | {"follows": {"kind": "reverses", "id": "no"}}, floors(), chart),
        *(
            commit(
                f"an expectation that holds, {name}",
                lower,
                able(["residuals", *both], available=[standing(amount)], carried=[note("assets:receivable", "income:interest", "1/7")]),
                chart,
                expecting(note("assets:receivable", "income:interest", "1/7")),
            )
            for name, amount in (("and too little available", "29.99"), ("and enough available", "30.00"))
        ),
        commit("recorded before the floor", lower | {"recorded": "2026-01-01T00:00:00.000Z"}, floors(standing("0.00")), chart),
    ]
    two = tx("two", pair(sales, bank, "1.00") + pair(sales, "assets:spare", "1.00", "USD"), key="k2")
    enough = standing("1.00")
    rows += [
        commit("the second pair is below", two, floors(enough, standing("0.99", "assets:spare", "USD")), chart),
        commit("the second pair is missing", two, floors(enough), chart),
        commit("both pairs are enough", two, floors(enough, standing("1.00", "assets:spare", "USD")), chart),
    ]
    charts = (
        ("a chart entry with neither type nor floor", {"shop": {}}),
        ("a chart entry with another field", {"shop": {"floor": [], "ceiling": []}}),
        ("a floor that is no list", {"shop": {"floor": {}}}),
        ("a floor of something that is no Money", {"shop": {"floor": [5]}}),
        ("two floors of one currency", {"shop": floored(("1", "EUR"), ("2", "EUR"))}),
        ("floors of two currencies, any sign", {"shop": floored(("-1", "EUR"), ("0", "USD"))}),
    )
    for name, entry in charts:
        rows.append(commit(name, plain, able(["floors"]), entry))
    return rows


def revaluing_commit_rows(commit, held) -> list:
    buy = bought("buy", key="kb")
    gain = revaluing("r", key="kr")
    back = undo("u", gain, key="ku")
    plain = move("p", "assets:bank", "income:sales", key="kp")
    holding = hold("h", pair("assets:bank", "assets:card", "3.00"), key="kh")
    capture = resolve("c", "captures", holding, holding["legs"], key="kc")
    second = tx("c", [holding["legs"][0], holding["legs"][1] | {"revalues": "USD"}],
                follows={"kind": "captures", "id": "h"}, key="kc")
    both = ["book", "revalues"]

    def able(features=both, book="EUR", **found):
        more = {} if book is None else {"book": book}
        return held(supports=list(features), **more, **found)

    rows = [
        commit("a revaluation, to a store that keeps them", gain, able()),
        commit("a revaluation, to a store that keeps books alone", gain, able(["book"])),
        commit("a revaluation, to a store that keeps revalues and no books", gain, able(["revalues"], None)),
        commit("a revaluation, to a store that lists nothing", gain, held()),
        commit("a revaluation, to a store whose books are in no currency", gain, able(book=None)),
        commit("a revaluation, to a store with other books", gain, able(book="JPY")),
        commit("no revaluation, to a store that keeps them", plain, able()),
        commit("a found byKey that revalues, not listed", move("p", "assets:bank", "income:sales", key="kr"), able(["book"], byKey=gain)),
        commit("a found byId that revalues, not listed", move("r", "assets:bank", "income:sales"), able(["book"], byId=gain | {"key": "r"})),
        commit("a found target that revalues, not listed", undo("x", move("r", "assets:bank", "income:sales")), able(["book"], target=gain)),
        commit("a found targetFollowedBy that revalues, not listed", undo("x", move("r", "assets:bank", "income:sales")), able(["book"], target=move("r", "assets:bank", "income:sales"), targetFollowedBy=undo("y", gain))),
        commit("a revaluation sent again", gain, able(byKey=gain, byId=gain)),
        commit("sent again with another currency revalued", revaluing("r", "JPY", key="kr"), able(byKey=gain, byId=gain)),
        commit("sent again as a plain move", move("r", USD_BANK, "income:fx", "3.00", key="kr"), able(byKey=gain, byId=gain)),
        commit("a revaluation reversed", back, able(target=gain)),
        commit("a reversal without its revalues", tx("u", [{k: v for k, v in item.items() if k != "revalues"} for item in back["legs"]], follows=back["follows"], key="ku"), able(target=gain)),
        commit("revaluing an income account", revaluing("r", account="income:other", key="kr"), able()),
        commit("account comes before book, for a revaluation", revaluing("r", account="income:other", key="kr"), able(book="JPY")),
        commit("a capture without revalues", capture, able([*both, "pending"], target=holding)),
        commit("a capture whose second leg revalues", second, able([*both, "pending"], target=holding)),
        commit("a hold with a leg that revalues", hold("h", gain["legs"], key="kh"), able([*both, "pending"])),
    ]
    floors = {"assets": floored(("0.00", "EUR"))}
    loss = tx("r", [leg("income:fx", "3.00"), leg(USD_BANK, "-3.00") | {"revalues": "USD"}], key="kr")
    standing = [{"account": USD_BANK, "amount": {"amount": "0.00", "currency": "EUR"}}]
    rows += [
        commit("a loss on an account with a floor asks for nothing available", loss, able([*both, "floors"]), floors),
        commit("available for the pair of a revaluing leg is ignored", loss, able([*both, "floors"], available=standing), floors),
    ]
    return rows


def outputs_commit_rows(commit, held) -> list:
    sale = issue("i", ("50.00", "20.00"), key="ki")
    use = redeem("u", [("i:1", "50.00"), ("i:2", "20.00")], change="10.00", key="ku")
    holding = hold("h", use["legs"], key="kh")
    capture = resolve("c", "captures", holding, holding["legs"], key="kc")
    void = resolve("v", "voids", holding, key="kv")
    back = undo("b", use, key="kb")
    both = ["pending", "outputs"]

    def stands(name, amount="-50.00", account=ANN, currency="EUR", effective="2026-03-01", metadata=None, **held_by):
        output = {"id": name, "account": account, "amount": {"amount": amount, "currency": currency}, "effective": effective}
        if metadata is not None:
            output["metadata"] = metadata
        return {"output": output, **held_by}

    first, second = stands("i:1"), stands("i:2", "-20.00")

    def loads(*outputs, features=("outputs",), **found):
        return held(supports=list(features), outputs=list(outputs), **found)

    def able(features=("outputs",), **found):
        return held(supports=list(features), **found)

    def on(description, data, found, chart=OUTPUTS, expect=None):
        return commit(description, data, found, chart, expect)

    rows = [
        on("outputs, to a store that lists them", sale, able()),
        on("outputs, to a store that lists nothing", sale, held()),
        commit("an output leg with no outputs in the chart, not listed", sale, held()),
        commit("outputs in the chart alone ask for the feature", move("p", "assets:bank", "income:sales"), held(), OUTPUTS),
        commit("outputs true before outputs false asks for the feature", move("p", "assets:bank", "income:sales"), held(), {VOUCHERS: {"outputs": True}, WALLET: {"outputs": False}}),
        commit("a chart that says outputs false asks for nothing", move("p", "assets:bank", "income:sales"), held(), {VOUCHERS: {"outputs": False}}),
        commit("a found byKey that spends, not listed", move("p", "assets:bank", "income:sales", key="ku"), held(byKey=use)),
        commit("a found byId with an output, not listed", move("i", "assets:bank", "income:sales"), held(byId=sale | {"key": "i"})),
        commit("a found target with an output, not listed", undo("x", move("i", "assets:bank", "income:sales")), held(target=sale)),
        on("not listed, before a conflict", sale | {"effective": "2026-03-02"}, held(byKey=sale, byId=sale)),
        on("a spend of what stands", use, loads(first, second)),
        on("what stands, given in another order", use, loads(second, first)),
        on("nothing loaded", use, able()),
        on("the second is not loaded", use, loads(first)),
        on("the second is spent", use, loads(first, stands("i:2", "-20.00", spentBy="z"))),
        on("the second is locked", use, loads(first, stands("i:2", "-20.00", lockedBy="z"))),
        on("the second has another amount", use, loads(first, stands("i:2", "-21.00"))),
        on("the second has another currency", use, loads(first, stands("i:2", "-20.00", currency="USD"))),
        on("the second is on another account", use, loads(first, stands("i:2", "-20.00", account=BEN))),
        on("the second has metadata", use, loads(first, stands("i:2", "-20.00", metadata={"a": "1"}))),
        on("the second has empty metadata", use, loads(first, stands("i:2", "-20.00", metadata={}))),
        on("the second was made later", use, loads(first, stands("i:2", "-20.00", effective="2026-03-02"))),
        on("a capture of a lock of its own", capture, loads(stands("i:1", lockedBy="h"), stands("i:2", "-20.00", lockedBy="h"), features=both, target=holding)),
        on("a capture of another lock", capture, loads(stands("i:1", lockedBy="h"), stands("i:2", "-20.00", lockedBy="z"), features=both, target=holding)),
        on("a capture of what is not locked", capture, loads(first, second, features=both, target=holding)),
        on("a capture of what is spent", capture, loads(first, stands("i:2", "-20.00", spentBy="h"), features=both, target=holding)),
        on("a reversal is no capture of a lock", back, loads(stands("u:2", "-10.00", lockedBy="u"), target=use)),
        on("a void needs no outputs", void, held(supports=both, target=holding)),
        on("a reversal of a spend needs what it spends", back, loads(stands("u:2", "-10.00"), target=use)),
        on("a reversal of a spend whose change is not loaded", back, able(target=use)),
        on("a retry is a duplicate although its outputs are spent", use, loads(stands("i:1", spentBy="u"), stands("i:2", "-20.00", spentBy="u"), byKey=use, byId=use)),
        on("a retry needs no outputs", use, able(byKey=use, byId=use)),
        on("an output that is not spent", use, loads(first, second, stands("i:3"))),
        on("the second output is there twice", use, loads(first, second, second)),
        on("outputs for a transaction that spends none", sale, loads(first)),
        on("outputs that are no list", use, held(supports=["outputs"], outputs={})),
    ]
    for name, faulty in (
        ("an entry with another field", second | {"at": NINE}),
        ("an entry without an output", {}),
        ("an entry with an empty spentBy", second | {"spentBy": ""}),
        ("an entry with a lockedBy that is no string", second | {"lockedBy": 1}),
        ("an output with another field", {"output": second["output"] | {"cost": "1"}}),
        ("an output without effective", {"output": without(second["output"], "effective")}),
        ("an output with an empty id", stands("", "-20.00")),
        ("an output on an account that is no name", stands("i:2", "-20.00", account="liabilities:")),
        ("an output of zero", stands("i:2", "0.00")),
        ("an output effective on no date", stands("i:2", "-20.00", effective="2026-02-30")),
        ("an output with metadata that is no string", stands("i:2", "-20.00", metadata={"a": 1})),
    ):
        rows.append(on(name, use, loads(first, faulty)))

    floored_chart = {VOUCHERS: {"outputs": True, "floor": floored(("1.00", "EUR"))["floor"]}}
    standing = lambda amount: [{"account": ANN, "amount": {"amount": amount, "currency": "EUR"}}]
    with_floors = ["outputs", "floors"]
    rows += [
        on("outputs and a floor: enough", use, loads(first, second, features=with_floors, available=standing("70.00")), floored_chart),
        on("outputs and a floor: enough by the change", use, loads(first, second, features=with_floors, available=standing("61.00")), floored_chart),
        on("outputs and a floor: too little", use, loads(first, second, features=with_floors, available=standing("60.99")), floored_chart),
        on("outputs and a floor: available is missing", use, loads(first, second, features=with_floors), floored_chart),
        on("output comes before the floor", use, loads(first, features=with_floors, available=standing("0.00")), floored_chart),
        on("output comes before carried", use, loads(first, features=["residuals", "outputs"], carried=[note(*INTEREST, "1/1")]), OUTPUTS, expecting(note(*INTEREST, "1/7"))),
        on("follows comes before output", use | {"follows": {"kind": "reverses", "id": "no"}}, loads(first)),
        on("recorded comes before output", use | {"recorded": "2026-01-01T00:00:00.000Z"}, loads(first)),
        on("account comes before output", redeem("u", [("i:1", "50.00")], account="assets:bank"), loads()),
    ]
    charts = (
        ("outputs that is no boolean", {"shop": {"outputs": 1}}),
        ("outputs that is null", {"shop": {"outputs": None}}),
        ("a chart entry of outputs alone", {"shop": {"outputs": True}}),
    )
    for name, chart in charts:
        rows.append(commit(name, move("p", "assets:bank", "income:sales"), able(), chart))
    return rows


def build_commit() -> str:
    return file_text(
        "ledger",
        "commit",
        "The check a store makes before it writes: what it was asked to commit and what it found.",
        provenance(),
        [{"op": "ledger.checkCommit", "description": "One case per row.", "rows": commit_rows()}],
    )



# --- book values ----------------------------------------------------------------------------------

USD_BANK, TRADING = "assets:bank:usd", "equity:trading"
BOOKS = [(USD_BANK, "USD"), (TRADING, "USD")]


def at_cost(account, amount, book, currency="USD", reporting="EUR"):
    """A leg with a book value."""
    return leg(account, amount, currency) | {"book": {"amount": book, "currency": reporting}}


def negate_text(text: str) -> str:
    return text[1:] if text.startswith("-") else "-" + text


def bought(identifier, amount="100.00", cost="92.00", **more):
    """Currency bought: it and the trading account at book value, the price through trading."""
    return tx(identifier, [
        at_cost(USD_BANK, amount, cost), at_cost(TRADING, "-" + amount, "-" + cost),
        leg(TRADING, cost), leg("assets:bank:eur", "-" + cost),
    ], **more)


def sold(identifier, amount, cost, price, **more):
    return tx(identifier, [
        at_cost(USD_BANK, "-" + amount, negate_text(cost)), at_cost(TRADING, amount, cost),
        leg(TRADING, "-" + price), leg("assets:bank:eur", price),
    ], **more)


def pair_of(first, second, identifier="p", **more):
    return tx(identifier, [first, second], **more)


def book_row(description, posts, **extra):
    extra.setdefault("book", "EUR")
    extra.setdefault("carrying", BOOKS)
    return row(description, posts, balances=[(USD_BANK, {}), (TRADING, {})], trials=({},), **extra)


def book_rows() -> list:
    rows = []

    def add(description, posts, **extra):
        rows.append(book_row(description, posts, **extra))

    buy = bought("buy")
    add("the cycle: bought, sold, and what is left on trading closed to income", [
        buy, sold("sell", "100.00", "92.00", "95.00"),
        move("close", TRADING, "income:fx", "3.00"),
    ], carrying=[*BOOKS, (USD_BANK, "JPY")])
    add("a sale at the average cost, of 14 of 68 units carried at 60.00", [
        bought("one", "14.00", "14.00"), bought("two", "54.00", "46.00"),
        sold("sale", "14.00", "12.35", "13.00"),
    ])
    add("a purchase reversed after a sale leaves a book on no units", [
        bought("one", "14.00", "14.00"), bought("two", "54.00", "46.00"),
        sold("sale", "14.00", "12.35", "13.00"),
        undo("back", bought("two", "54.00", "46.00")),
    ])
    good = (at_cost("assets:a", "100.00", "92.00"), at_cost("assets:b", "-100.00", "-92.00"))
    first = good[0]
    for name, second in (
        ("the second leg has its book", good[1]),
        ("the second books do not sum to zero", at_cost("assets:b", "-100.00", "-91.99")),
        ("the second book is finer and does not sum to zero", at_cost("assets:b", "-100.00", "-92.001")),
        ("the second book is finer and the same", at_cost("assets:b", "-100.00", "-92.000")),
        ("the second book is no object", leg("assets:b", "-100.00", "USD") | {"book": "-92.00"}),
        ("the second book is null", leg("assets:b", "-100.00", "USD") | {"book": None}),
        ("the second book has another field", leg("assets:b", "-100.00", "USD") | {"book": {"amount": "-92.00", "currency": "EUR", "rate": "1"}}),
        ("the second book has a number for its amount", leg("assets:b", "-100.00", "USD") | {"book": {"amount": -92, "currency": "EUR"}}),
    ):
        add(name, [pair_of(first, second)], carrying=[("assets:a", "USD"), ("assets:b", "USD")])
    # one fault each: the books balance with or without the rule named, so only that rule refuses
    for name, legs in (
        ("the second leg has none", [at_cost("assets:a", "100.00", "0.00"), leg("assets:b", "-100.00", "USD")]),
        ("the second book has the other sign", [
            first, at_cost("assets:b", "-100.00", "92.00"),
            at_cost("assets:c", "-100.00", "-184.00"), at_cost("assets:d", "100.00", "0.00"),
        ]),
        ("the second book is in another currency", [
            first, at_cost("assets:b", "-100.00", "-92", reporting="JPY"),
            at_cost("assets:c", "100.00", "92", reporting="JPY"), at_cost("assets:d", "-100.00", "-92.00"),
        ]),
    ):
        add(name, [tx("p", legs)], carrying=[("assets:a", "USD"), ("assets:b", "USD")])
    add("a leg has no book and the books of the others sum to zero", [
        tx("p", [good[0], good[1], leg("assets:c", "-5.00", "USD"), leg("assets:d", "5.00", "USD")]),
    ])
    add("two currencies of books, each summing to zero", [
        tx("p", [
            good[0], good[1],
            at_cost("assets:c", "5.00", "700", reporting="JPY"), at_cost("assets:d", "-5.00", "-700", reporting="JPY"),
        ]),
    ])
    add("the second leg is in the books' currency and has a book", [
        tx("p", [leg("assets:a", "100.00"), at_cost("assets:b", "-100.00", "0.00", "EUR")]),
    ])
    add("the books' currency is that of the books, not the journal's", [
        tx("p", [leg("assets:a", "1.00", "USD"), at_cost("assets:b", "-1.00", "0.00", "USD", "USD")]),
    ])
    add("a book of zero, on a debit and on a credit", [
        pair_of(at_cost("assets:a", "0.01", "0.00"), at_cost("assets:b", "-0.01", "0.00")),
        pair_of(at_cost("assets:a", "0.01", "0"), at_cost("assets:b", "-0.01", "-0.00"), "q"),
    ], carrying=[("assets:a", "USD"), ("assets:b", "USD")])
    add("two foreign currencies, each with its books", [
        tx("x", [
            at_cost("assets:usd", "-10.00", "-9.00"), at_cost(TRADING, "10.00", "9.00"),
            at_cost(TRADING, "-1400", "-9.00", "JPY"), at_cost("assets:jpy", "1400", "9.00", "JPY"),
        ]),
    ], carrying=[("assets:jpy", "JPY"), ("assets:usd", "USD"), ("assets:jpy", "USD")])
    add("legs in the books' currency alone need no book", [move("m", "assets:bank:eur", "income:sales")])
    add("a transaction without any book is allowed in any currency", [move("m", USD_BANK, "income:sales", currency="USD")])
    add("a journal with no books' currency refuses books", [buy, move("m", "assets:bank:eur", "income:sales")], book=None, carrying=None)
    add("a journal in another books' currency refuses them", [buy, move("m", USD_BANK, "income:sales", currency="USD")], book="JPY")
    add("account comes before book", [pair_of(at_cost("asset:a", "1.00", "1.00"), at_cost("assets:b", "-1.00", "-1.00"))], book="JPY")
    add("book comes before follows", [undo("u", buy)], book="JPY")
    add("recorded comes before book", [move("m", "assets:bank:eur", "income:sales"), bought("late", recorded="2026-02-01T00:00:00.000Z")], book="JPY")
    # idempotency
    add("sent again, with books of another scale", [buy, bought("again", key="buy"), bought("buy", "100.00", "92.000")])
    add("sent again with other books", [buy, bought("buy", "100.00", "92.01")])
    add("sent again without its books", [buy, tx("buy", [
        leg(USD_BANK, "100.00", "USD"), leg(TRADING, "-100.00", "USD"), leg(TRADING, "92.00"), leg("assets:bank:eur", "-92.00"),
    ])])
    add("sent again in other books", [buy, tx("buy", [
        at_cost(USD_BANK, "100.00", "92", reporting="JPY"), at_cost(TRADING, "-100.00", "-92", reporting="JPY"),
        at_cost(TRADING, "92.00", "92", "EUR", "JPY"), at_cost("assets:bank:eur", "-92.00", "-92", "EUR", "JPY"),
    ])])
    # reversals
    add("a reversal negates the books", [buy, undo("back", buy)])
    keeps = undo("back", buy)
    keeps["legs"][0]["book"] = {"amount": "-91.99", "currency": "EUR"}
    keeps["legs"][1]["book"] = {"amount": "91.99", "currency": "EUR"}
    add("a reversal with other books is none", [buy, keeps])
    bare = undo("back", buy)
    for item in bare["legs"]:
        item.pop("book", None)
    add("a reversal without the books is none", [buy, bare])
    # carrying
    plain = move("plain", USD_BANK, "income:sales", "5.00", "USD")
    add("a leg without a book: the cost of its account is unknown, others are not", [buy, plain],
        carrying=[*BOOKS, ("income:sales", "USD"), (USD_BANK, "JPY")])
    add("unknown it stays when that leg is reversed", [buy, plain, undo("back", plain)])
    add("reversing a booked transaction leaves zero, not unknown", [buy, undo("back", buy)])
    add("exactly the account, not those under it", [buy], carrying=[("assets:bank", "USD"), ("assets", "USD"), (USD_BANK, "USD")])
    add("the finest leg and book give the scale", [
        bought("a", "1.000001", "0.9000"), bought("b", "2", "1"),
    ])
    holding = hold("h", bought("x")["legs"])
    add("an open hold is left out", [buy, holding])
    add("a capture counts, with books of its own", [
        holding, resolve("c", "captures", holding, bought("x", "50.00", "47.00")["legs"]),
    ])
    add("a void leaves nothing", [holding, resolve("v", "voids", holding)])
    add("a hold without books, then a capture with them", [
        hold("h", [leg(USD_BANK, "1.00", "USD"), leg(TRADING, "-1.00", "USD")]),
        resolve("c", "captures", hold("h", []), [at_cost(USD_BANK, "1.00", "0.90"), at_cost(TRADING, "-1.00", "-0.90")]),
    ])
    add("what carrying refuses", [buy], carrying=[
        (USD_BANK, "EUR"), ("asset:x", "USD"), ("assets:", "USD"), (USD_BANK, "XYZ"), (USD_BANK, 1), (1, "USD"),
    ])
    add("carrying of a journal without a books' currency", [move("m", "assets:bank:eur", "income:sales")], book=None)
    add("carrying of an account no leg has", [], carrying=[("assets:nothing", "USD"), ("assets:nothing", "JPY"), ("assets:nothing", "KWD")])
    add("carrying in books of no decimals", [
        pair_of(at_cost("assets:a", "1.00", "150", reporting="JPY"), at_cost("assets:b", "-1.00", "-150", reporting="JPY")),
    ], book="JPY", carrying=[("assets:a", "USD"), ("assets:c", "EUR")])
    return rows


def book_output_rows() -> list:
    """Outputs that carry books: a spend negates them too."""
    wallet = {WALLET: {"outputs": True}}

    def coin_leg(amount, book):
        return at_cost(WALLET, amount, book) | {"output": {}}

    def spending(name, amount, book):
        base = used(WALLET, amount, name, "USD")
        return base if book is None else base | {"book": {"amount": book, "currency": "EUR"}}

    def issue_of(identifier="i", amount="10.00", book="9.00"):
        return tx(identifier, [coin_leg(amount, book), at_cost(TRADING, "-" + amount, "-" + book)])

    def spend_of(identifier, name, amount, book, **more):
        other = at_cost(TRADING, amount, book) if book is not None else leg(TRADING, amount, "USD")
        return tx(identifier, [spending(name, "-" + amount, None if book is None else "-" + book), other], **more)

    made_ = issue_of()
    spent = spend_of("s", "i:0", "10.00", "9.00")
    part = tx("part", [
        spending("i:0", "-10.00", "-9.00"), coin_leg("7.00", "6.30"), at_cost(TRADING, "3.00", "2.70"),
    ])
    rows = []

    def add(description, posts, **extra):
        rows.append(book_row(description, posts, chart=wallet, unspent=[(WALLET,)],
                             carrying=[(WALLET, "USD"), (TRADING, "USD")], **extra))

    add("an output keeps its book, and a spend negates it", [made_, spent])
    add("part spent: the change takes the rest of the book", [made_, part])
    add("a spend with another book", [made_, spend_of("s", "i:0", "10.00", "8.99")])
    add("a spend with a book of zero", [made_, spend_of("s", "i:0", "10.00", "0.00")])
    add("a spend with no book of an output with one", [made_, spend_of("s", "i:0", "10.00", None)])
    add("a spend with a book of an output with none", [
        tx("i", [leg(WALLET, "10.00", "USD") | {"output": {}}, leg(TRADING, "-10.00", "USD")]), spent,
    ])
    add("a spend of the same value at another scale", [made_, spend_of("s", "i:0", "10.00", "9.000")])
    add("the second spend has another book", [
        issue_of(), issue_of("j"),
        tx("s", [spending("i:0", "-10.00", "-9.00"), spending("j:0", "-10.00", "-8.00"), at_cost(TRADING, "20.00", "17.00")]),
    ])
    add("a reversal of a spend restores the book", [made_, spent, undo("back", spent), spend_of("again", "back:0", "10.00", "9.00")])
    holding = hold("h", spent["legs"])
    add("a hold locks a booked output, and its capture has its books", [made_, holding, resolve("c", "captures", holding, holding["legs"])])
    add("a capture of a hold of outputs with other books", [
        made_, holding,
        resolve("c", "captures", holding, spend_of("x", "i:0", "10.00", "8.00")["legs"]),
    ])
    add("a void releases the output with its book", [made_, holding, resolve("v", "voids", holding)])
    return rows


def random_book_row(rng: random.Random, number: int) -> dict:
    """Purchases, sales at the average cost, holds, what resolves them and reversals."""
    journal = Journal(None, "EUR")
    posts, holding = [], []
    cents = lambda units: money_text(Fraction(units, 100), 2)
    for step in range(rng.randrange(6, 16)):
        name = f"t{step}"
        choice = rng.choice(("buy", "buy", "sell", "sell", "hold", "capture", "void", "reverse", "plain"))
        held = journal.carrying(USD_BANK, "USD")
        if choice == "sell" and held is not None and Fraction(held["quantity"]["amount"]) > 0 and Fraction(held["book"]["amount"]) >= 0:
            quantity = int(Fraction(held["quantity"]["amount"]) * 100)
            part = cents(quantity if rng.random() < 0.25 else rng.randrange(1, quantity + 1))
            plainly = {name: {k: of[k] for k in ("amount", "currency")} for name, of in held.items()}
            cost = average_cost(plainly, {"amount": part, "currency": "USD"}, rng.choice(MODES))["amount"]
            data = sold(name, part, cost, cents(rng.randrange(1, 10000)))
        elif choice == "capture" and holding:
            target = holding.pop()
            data = resolve(name, "captures", target, target["legs"])
        elif choice == "void" and holding:
            data = resolve(name, "voids", holding.pop())
        elif choice == "reverse" and posts:
            target = rng.choice(posts)
            if target.get("pending") is not None or target.get("follows", {}).get("kind") in ("voids", "expires"):
                continue
            data = undo(name, target)
        elif choice == "plain" and number % 4 == 0:
            data = move(name, USD_BANK, "income:sales", cents(rng.randrange(1, 500)), "USD")
        else:
            data = bought(name, cents(rng.randrange(1, 10000)), cents(rng.randrange(0, 10000)))
            if choice == "hold":
                data = data | {"pending": {}}
        if attempt(journal.post, data) == ("stored", name):
            posts.append(data)
            if data.get("pending") is not None:
                holding.append(data)
    return book_row(f"random {number}", posts, carrying=[*BOOKS, ("assets:bank:eur", "USD")])


def book_commit_rows(commit, held) -> list:
    buy = bought("buy", key="kb")
    holding = hold("h", buy["legs"], key="kh")
    capture = resolve("c", "captures", holding, holding["legs"], key="kc")
    void = resolve("v", "voids", holding, key="kv")
    back = undo("b", buy, key="kk")
    plain = move("p", "assets:bank", "income:sales", key="kp")

    def able(features=("book",), book="EUR", **found):
        more = {} if book is None else {"book": book}
        return held(supports=list(features), **more, **found)

    both = ("book", "pending")
    rows = [
        commit("books, to a store that keeps them", buy, able()),
        commit("books, to a store that lists nothing", buy, held()),
        commit("books, to a store that names a currency and no feature", buy, held(book="EUR")),
        commit("no books, to a store that names a currency and no feature", plain, held(book="EUR")),
        commit("no books, to a store that keeps them", plain, able()),
        commit("books, to a store whose books are in no currency", buy, able(book=None)),
        commit("books, to a store with other books", buy, able(book="JPY")),
        commit("a books' currency that is not known", plain, able(book="XYZ")),
        commit("a books' currency that is no string", plain, able(book=1)),
        commit("a found byKey with books, not listed", move("p", "assets:bank", "income:sales", key="kb"), held(byKey=buy)),
        commit("a found byId with books, not listed", move("buy", "assets:bank", "income:sales"), held(byId=buy | {"key": "buy"})),
        commit("a found target with books, not listed", undo("x", move("buy", "assets:bank", "income:sales")), held(target=buy)),
        commit("a found targetFollowedBy with books, not listed", undo("x", move("buy", "assets:bank", "income:sales")), held(target=move("buy", "assets:bank", "income:sales"), targetFollowedBy=undo("y", buy))),
        commit("not listed, before a conflict", buy | {"effective": "2026-03-02"}, held(byKey=buy, byId=buy)),
        commit("a retry is a duplicate, in whatever books", buy, able(book="JPY", byKey=buy, byId=buy)),
        commit("a retry with other books", bought("buy", "100.00", "92.01", key="kb"), able(byKey=buy, byId=buy)),
        commit("a reversal with the books negated", back, able(target=buy)),
        commit("book comes before follows", back | {"follows": {"kind": "reverses", "id": "no"}}, able(book="JPY")),
        commit("account comes before book", pair_of(at_cost("asset:a", "1.00", "1.00"), at_cost("assets:b", "-1.00", "-1.00")), able(book="JPY")),
        commit("recorded comes before book", buy | {"recorded": "2026-01-01T00:00:00.000Z"}, able(book="JPY")),
        commit("a hold with books", holding, able(both)),
        commit("a capture with other books", resolve("c", "captures", holding, bought("x", "100.00", "1.00")["legs"], key="kc"), able(both, target=holding)),
        commit("a void of a hold with books needs the feature", void, held(supports=["pending"], target=holding)),
        commit("a void of a hold with books", void, able(both, target=holding)),
        commit("a capture of a hold with books", capture, able(both, target=holding)),
    ]
    wallet = {WALLET: {"outputs": True}}
    spend = tx("s", [
        used(WALLET, "-10.00", "i:0", "USD") | {"book": {"amount": "-9.00", "currency": "EUR"}},
        at_cost(TRADING, "10.00", "9.00"),
    ], key="ks")
    unbooked = tx("s", [used(WALLET, "-10.00", "i:0", "USD"), leg(TRADING, "10.00", "USD")], key="ks")

    def stands(book="9.00", currency="EUR"):
        output = {"id": "i:0", "account": WALLET, "amount": {"amount": "10.00", "currency": "USD"}, "effective": "2026-03-01"}
        if book is not None:
            output["book"] = {"amount": book, "currency": currency}
        return [{"output": output}]

    listed = ("outputs", "book")
    for name, data, loaded, features in (
        ("a spend of a booked output", spend, stands(), listed),
        ("a spend with another book than stored", spend, stands("8.99"), listed),
        ("a spend with a book in another currency than stored", spend, stands(currency="JPY"), listed),
        ("a spend with a book of an output stored without", spend, stands(None), listed),
        ("a spend without a book of an output stored with one", unbooked, stands(), listed),
        ("a spend without a book of an output without", unbooked, stands(None), ("outputs",)),
        ("a booked output loaded and the feature not listed", unbooked, stands(), ("outputs",)),
        ("a stored book of the other sign", spend, stands("-9.00"), listed),
        ("a stored book in the amount's currency", spend, stands("10.00", "USD"), listed),
    ):
        rows.append(commit(name, data, held(supports=list(features), outputs=loaded, **({"book": "EUR"} if "book" in features else {})), wallet))
    return rows + revaluing_commit_rows(commit, held)


def average_row(description, quantity, book, part, *rounding, currency="USD", reporting="EUR", sold_in=None) -> dict:
    of = {"quantity": {"amount": quantity, "currency": currency}, "book": {"amount": book, "currency": reporting}}
    amount = {"amount": part, "currency": sold_in or currency}
    out = {"description": description, "of": of, "sold": amount}
    if rounding:
        out["rounding"] = rounding[0]
    out["result"] = attempt(average_cost, of, amount, *rounding)
    return out


def average_rows() -> list:
    rows = [
        average_row("14 of 68 units carried at 60.00", "68", "60.00", "14"),
        average_row("the whole quantity takes the whole book", "68", "60.00", "68"),
        average_row("with no mode a tie goes away from zero, not to the even cent", "2", "0.01", "1"),
        average_row("the whole takes a book finer than the currency", "3.00", "0.005", "3.00", "floor"),
        average_row("a part of a finer book, at its scale", "3", "0.005", "2", "ceil"),
        average_row("a finer book sets the scale", "3.00", "1.0000", "1.00"),
        average_row("a coarser book is at the currency's scale", "3.00", "1", "1.00"),
        average_row("books of no decimals", "3.00", "100", "1.00", reporting="JPY"),
        average_row("a finer part", "3", "10.00", "0.000001"),
        average_row("a finer quantity, all of it", "0.000003", "10.00", "0.000003"),
        average_row("a book of zero", "3.00", "0.00", "1.00"),
        average_row("a quantity of another scale than the part", "3.000", "10.00", "3"),
        average_row("a quantity of no decimals", "300", "2.00", "100.00", currency="JPY"),
        average_row("a liability: paying back part of a foreign loan", "-68", "-60.00", "14"),
        average_row("a liability, all of it", "-68", "-60.00", "68"),
        average_row("a liability with a book of zero", "-68", "0.00", "14"),
    ]
    for mode in (*MODES, "unnecessary"):
        for name, quantity, book in (
            ("a tie up to an even cent", "2", "0.03"), ("a tie up to an odd cent", "2", "0.01"),
            ("a third", "3", "1.00"), ("two thirds", "3", "2.00"), ("no remainder", "4", "1.00"),
        ):
            rows.append(average_row(f"{mode}: {name}", quantity, book, "1", mode))
            rows.append(average_row(f"{mode}: {name}, owed", "-" + quantity, "-" + book, "1", mode))
    for name, args in (
        ("a part of zero", ("68", "60.00", "0")),
        ("a part below zero", ("68", "60.00", "-1")),
        ("a part more than there is", ("68", "60.00", "68.01")),
        ("a part more than is owed", ("-68", "-60.00", "69")),
        ("a quantity of zero", ("0", "1.65", "1")),
        ("a book below zero on a quantity above", ("68", "-60.00", "14")),
        ("a book above zero on a quantity below", ("-68", "60.00", "14")),
    ):
        rows.append(average_row(name, *args))
    rows.append(average_row("a part in another currency", "68", "60.00", "14", sold_in="EUR"))
    rows.append(average_row("a rounding that is not known", "68", "60.00", "14", "up"))
    rng = random.Random(SEED + 500)
    for number in range(100):
        sign = "-" if number % 2 else ""
        places = rng.randrange(0, 4)
        quantity = rng.randrange(1, 10**6)
        part = quantity if number % 10 == 0 else rng.randrange(1, quantity + 1)
        book_places = rng.randrange(0, 7)
        book = rng.randrange(0, 10**8)
        rows.append(average_row(
            f"random {number}",
            sign + money_text(Fraction(quantity, 10**places), places),
            ("" if book == 0 else sign) + money_text(Fraction(book, 10**book_places), book_places),
            money_text(Fraction(part, 10**places), places),
            rng.choice(MODES),
        ))
    return rows


def build_book() -> str:
    return file_text(
        "ledger",
        "book",
        "The average cost of a part of what an account carries at a book value.",
        provenance(),
        [{"op": "ledger.averageCost", "description": "One case per row.", "rows": average_rows()}],
    )


# Revaluation (ducat-523.12), from "Revaluation" in the design.

CARRIED = [(USD_BANK, "USD"), (TRADING, "USD")]
DAY = "2026-03-31"


def revaluing(identifier, currency="USD", amount="3.00", account=USD_BANK, against="income:fx", **more):
    """A leg that revalues and the other side."""
    more.setdefault("effective", DAY)
    return tx(identifier, [
        leg(account, amount) | {"revalues": currency},
        leg(against, negate_text(amount)),
    ], **more)


def revaluing_rows() -> list:
    rows = []

    def add(description, posts, **extra):
        extra.setdefault("carrying", CARRIED)
        rows.append(book_row(description, posts, **extra))

    buy = bought("buy")
    gain = revaluing("gain")
    back = undo("back", gain, effective="2026-04-01")

    def sale(cost, identifier="sell"):
        return sold(identifier, "100.00", cost, "95.00", effective="2026-04-10")

    realised = move("realised", TRADING, "income:fx", "3.00", effective="2026-04-10")
    add("the cycle, the revaluation reversed: it leaves at cost and the sale realises the gain",
        [buy, gain, back, sale("92.00"), realised])
    add("the cycle, the revaluation left in place: it leaves at the value",
        [buy, gain, sale("95.00")])
    add("a loss", [buy, revaluing("loss", amount="-4.00")])
    add("a liability", [
        tx("borrow", [
            at_cost("liabilities:loan:usd", "-100.00", "-92.00"), at_cost(TRADING, "100.00", "92.00"),
            leg(TRADING, "-92.00"), leg("assets:bank:eur", "92.00"),
        ]),
        revaluing("loss", account="liabilities:loan:usd", amount="-3.00"),
    ], carrying=[("liabilities:loan:usd", "USD"), (TRADING, "USD")])
    add("an account that never held the currency", [revaluing("gain")], carrying=[(USD_BANK, "USD"), (USD_BANK, "JPY")])
    add("two currencies revalued, each its own account's book", [
        buy, gain, revaluing("yen", "JPY", "-1.25"),
    ], carrying=[*CARRIED, (USD_BANK, "JPY")])
    add("a revaluation in books of no decimals", [
        revaluing_in("a", "JPY", "300", "USD"),
    ], book="JPY")
    add("a finer revaluation gives the book its scale", [buy, revaluing("gain", amount="3.0010")])
    add("an unbooked leg stays unknown with a revaluation", [
        move("plain", USD_BANK, "income:sales", "5.00", "USD"), gain,
    ])
    add("a revaluation on another account of the same name's start", [buy, revaluing("gain", account="assets:bank:usd:fees")],
        carrying=[*CARRIED, ("assets:bank:usd:fees", "USD"), ("assets:bank", "USD")])

    # the books' currency is that of the leg's amount, wherever the leg stands
    good = [at_cost("assets:a", "100.00", "92.00"), at_cost("assets:b", "-100.00", "-92.00")]
    second = [leg("income:fx", "-3.00"), leg(USD_BANK, "3.00") | {"revalues": "USD"}]
    add("the second leg revalues", [tx("p", second)])
    add("the second leg revalues beside booked legs", [tx("p", [*good, *second])])
    add("the second leg revalues and another leg has no book", [
        tx("p", [*second, leg("assets:c", "5.00", "JPY"), leg("assets:d", "-5.00", "JPY")]),
    ])
    add("books in another currency than the revaluing leg", [
        tx("p", [
            at_cost("assets:a", "100.00", "92", reporting="JPY"), at_cost("assets:b", "-100.00", "-92", reporting="JPY"),
            *second,
        ]),
    ], book="JPY")
    add("revaluing legs in two currencies", [
        tx("p", [
            *second, leg("income:fx", "-3", "JPY"), leg(USD_BANK, "3", "JPY") | {"revalues": "USD"},
        ]),
    ])
    add("every leg revalues, in two currencies", [
        tx("p", [
            leg("income:fx", "-3.00") | {"revalues": "USD"}, leg(USD_BANK, "3.00") | {"revalues": "USD"},
            leg("income:fx", "-3", "JPY") | {"revalues": "USD"}, leg(USD_BANK, "3", "JPY") | {"revalues": "USD"},
        ]),
    ])
    for name, value in (
        ("a number", 1), ("null", None), ("unknown", "XYZ"), ("empty", ""), ("its own amount's currency", "EUR"),
    ):
        add(f"revalues is {name}", [tx("p", [second[0], second[1] | {"revalues": value}])])
    add("revalues beside a book", [
        tx("p", [
            leg("income:fx", "-3.00") | {"book": {"amount": "-3", "currency": "JPY"}},
            leg(USD_BANK, "3.00") | {"revalues": "USD", "book": {"amount": "3", "currency": "JPY"}},
        ]),
    ], book="JPY")
    wallet = {"liabilities:wallet": {"outputs": True}}
    add("revalues beside an output", [
        tx("p", [
            leg("income:fx", "3.00"),
            leg("liabilities:wallet", "-3.00") | {"output": {}, "revalues": "USD"},
        ]),
    ], chart=wallet)
    add("revalues beside a spend", [
        tx("i", [leg("liabilities:wallet", "-3.00") | {"output": {}}, leg("assets:bank:eur", "3.00")]),
        tx("p", [
            leg("income:fx", "-3.00"),
            leg("liabilities:wallet", "3.00") | {"spends": {"id": "i:0"}, "revalues": "USD"},
        ]),
    ], chart=wallet)
    add("an account of outputs takes no leg that revalues", [
        revaluing("p", account="liabilities:wallet"),
    ], chart=wallet)
    add("a hold with a leg that revalues", [hold("h", second)])

    # the journal's rules
    for name, account in (("income", "income:other"), ("expenses", "expenses:fx"), ("equity", "equity:trading"), ("no type", "asset:x")):
        add(f"the second leg revalues an account of {name}", [
            tx("p", [leg("assets:a", "-3.00"), leg(account, "3.00") | {"revalues": "USD"}]),
        ])
    add("a chart names the types", [revaluing("p", account="stock:usd", against="assets:x")], chart={"stock": {"type": "asset"}})
    add("account comes before book", [revaluing("p", account="income:other")], book="JPY")
    add("a journal in other books refuses a revaluation", [gain], book="JPY")
    add("a journal with no books' currency refuses a revaluation", [gain], book=None, carrying=None)

    holding = hold("h", pair("assets:card", "assets:bank", "5.00"))
    add("a capture whose second leg revalues", [
        holding, tx("c", [holding["legs"][0], holding["legs"][1] | {"revalues": "USD"}],
                    follows={"kind": "captures", "id": "h"}),
    ])

    # reversals
    add("a reversal keeps revalues", [gain, back])
    last = tx("p", second)
    add("a reversal keeps revalues on a second leg", [last, undo("u", last)])
    bare = undo("u", gain)
    del bare["legs"][0]["revalues"]
    add("a reversal without revalues is none", [gain, bare])
    other = undo("u", gain)
    other["legs"][0]["revalues"] = "JPY"
    add("a reversal that revalues another currency is none", [gain, other])
    added = undo("u", move("m", USD_BANK, "income:fx", "3.00"))
    added["legs"][0]["revalues"] = "USD"
    add("a reversal that adds revalues is none", [move("m", USD_BANK, "income:fx", "3.00"), added])

    # idempotency
    keyed = revaluing("gain", key="fx:2026-03:1")
    add("sent again", [keyed, revaluing("other", key="fx:2026-03:1")])
    add("sent again with another currency revalued", [keyed, revaluing("gain", "JPY", key="fx:2026-03:1")])
    add("sent again without revalues", [keyed, move("gain", USD_BANK, "income:fx", "3.00", effective=DAY, key="fx:2026-03:1")])

    # available and floors leave these legs out, balances don't
    floors = {"assets": floored(("0.00", "EUR"))}
    add("a loss is not refused by a floor and a gain gives nothing to spend", [
        revaluing("loss", amount="-4.00"),
        revaluing("gain", amount="10.00"),
        move("pay", "income:fx", USD_BANK, "1.00", effective=DAY),
    ], chart=floors, available=["assets", USD_BANK, "income"], holds=[{}])

    # carrying within bounds
    later = revaluing("gain", recorded="2026-04-01T09:00:00.000Z")
    unbooked = move("plain", USD_BANK, "income:sales", "5.00", "USD", effective="2026-04-05", recorded="2026-04-05T09:00:00.000Z")
    ats = [
        {}, {"effective": "2026-02-28"}, {"effective": "2026-03-01"}, {"effective": "2026-03-30"},
        {"effective": DAY}, {"effective": "2026-04-05"}, {"recorded": "2026-03-01T08:59:59.999Z"},
        {"recorded": "2026-03-01T09:00:00.000Z"}, {"recorded": "2026-04-01T09:00:00.000Z"},
        {"effective": DAY, "recorded": "2026-03-01T09:00:00.000Z"},
        {"effective": "2026-03-01", "recorded": "2026-04-05T09:00:00.000Z"},
    ]
    add("carrying within bounds, a revaluation and a later leg without a book", [buy, later, unbooked],
        carrying=[(USD_BANK, "USD"), *[(USD_BANK, "USD", at) for at in ats]])
    holding = hold("h", bought("x")["legs"])
    add("within bounds, a hold is left out and its capture counts from its own date", [
        holding,
        resolve("c", "captures", holding, bought("x", "50.00", "47.00")["legs"], effective="2026-03-05"),
    ], carrying=[(USD_BANK, "USD", {"effective": "2026-03-01"}), (USD_BANK, "USD", {"effective": "2026-03-05"})])
    add("bounds that carrying refuses", [buy], carrying=[
        (USD_BANK, "USD", {"effective": "2026-02-30"}), (USD_BANK, "USD", {"effective": "today"}),
        (USD_BANK, "USD", {"recorded": "2026-03-01"}), (USD_BANK, "USD", {"day": DAY}),
        (USD_BANK, "EUR", {}), ("assets:", "USD", {"effective": DAY}),
    ])
    return rows


def revaluing_in(identifier, currency, amount, revalued):
    return tx(identifier, [
        leg(USD_BANK, amount, currency) | {"revalues": revalued},
        leg("income:fx", "-" + amount, currency),
    ])


def revaluation(data: dict) -> dict:
    """`revalue`, from its fields: the balances and rates as JSON, the result's transaction or None."""
    fields = dict(data)
    taken = ("balances", "rates", "gain", "rounding")
    balances, rates, gain = (fields.pop(name, None) for name in taken[:3])
    given_mode = "rounding" in fields
    mode = fields.pop("rounding", "halfExpand")
    if set(fields) - {"id", "effective", "recorded", "key", "description", "metadata"}:
        raise Refused("type")
    gain = account_name(gain)
    if given_mode and not isinstance(mode, str):
        raise Refused("type")
    if not isinstance(balances, list) or not isinstance(rates, list):
        raise Refused("type")
    books, held, seen = None, [], set()
    for item in balances:
        if not isinstance(item, dict) or set(item) - {"account", "quantity", "book"}:
            raise Refused("type")
        account = account_name(item.get("account"))
        if "quantity" not in item or "book" not in item:
            raise Refused("type")
        currency, quantity, _ = read_amount(item["quantity"])
        reporting, book, scale = read_amount(item["book"])
        books = books or reporting
        if reporting != books or currency == books or account == gain or (account, currency) in seen:
            raise Refused("range")
        seen.add((account, currency))
        held.append((account, currency, quantity, book, scale))
    if books is None:
        raise Refused("range")
    pairs = {}
    for item in rates:
        rate = read_rate(item)
        pair = (rate["from"], rate["to"])
        if pair[0] == pair[1] or pair in pairs:
            raise Refused("range")
        pairs[pair] = rate
    used, legs = {}, []
    for account, currency, quantity, book, scale in held:
        value = Fraction(0)
        if quantity:
            rate = pairs.get((currency, books))
            if rate is None:
                raise Refused("range")
            used[currency] = rate
            exact = quantity * read_ratio(rate["rate"]) * 10 ** EXPONENT[books]
            if exact.denominator != 1 and mode not in MODES:
                raise Refused("range")
            value = Fraction(round_units(exact, mode), 10 ** EXPONENT[books])
        difference = value - book
        if difference:
            places = max(EXPONENT[books], scale)
            legs.append(posting(account, difference, books, places) | {"revalues": currency})
            legs.append(posting(gain, -difference, books, places))
    if "id" not in fields or "effective" not in fields:
        raise Refused("type")
    check_date(fields["effective"])
    if not legs:
        # the other fields are checked although nothing differs
        read_transaction({"version": 1, **fields, "legs": [leg("assets:a", "1.00"), leg("assets:b", "-1.00")]})
        return {"transaction": None}
    made = {"version": 1}
    made.update({name: value for name, value in fields.items() if (name, value) not in (("description", ""), ("metadata", {}))})
    made["legs"] = legs
    # an empty list of rates is none
    if used:
        made["rates"] = list(used.values())
    read_transaction(made)
    return {"transaction": made}


USD_EUR = {"from": "USD", "to": "EUR", "rate": "0.95"}
JPY_EUR = {"from": "JPY", "to": "EUR", "rate": "0.0062"}


def held_at(account=USD_BANK, quantity="100.00", book="92.00", currency="USD", reporting="EUR") -> dict:
    return {
        "account": account,
        "quantity": {"amount": quantity, "currency": currency},
        "book": {"amount": book, "currency": reporting},
    }


def revalue_fields(balances=None, rates=None, **more) -> dict:
    return {
        "balances": [held_at()] if balances is None else balances,
        "rates": [USD_EUR] if rates is None else rates,
        "gain": "income:fx", "id": "fx-march", "effective": DAY, **more,
    }


def revalue_rows() -> list:
    second = "assets:wallet:usd"
    yen = held_at("assets:bank:jpy", "10000", "60.00", "JPY")
    cases = [
        ("a gain", revalue_fields()),
        ("a loss", revalue_fields(rates=[USD_EUR | {"rate": "0.9"}])),
        ("nothing differs", revalue_fields(rates=[USD_EUR | {"rate": "0.92"}])),
        ("nothing differs once rounded", revalue_fields(rates=[USD_EUR | {"rate": "0.92004"}])),
        ("a liability", revalue_fields([held_at("liabilities:loan:usd", "-100.00", "-92.00")])),
        ("a book of the other sign is set right", revalue_fields([held_at(book="-1.00")])),
        ("zero units: what is left of the book is taken off, with no rate", revalue_fields([held_at(quantity="0.00", book="0.35")], [])),
        ("zero units carried at zero", revalue_fields([held_at(quantity="0.00", book="0.00")], [])),
        ("zero units and an unneeded rate, which is not kept", revalue_fields([held_at(quantity="0.00", book="0.35")])),
        ("two currencies, in the order of the balances", revalue_fields([yen, held_at()], [USD_EUR, JPY_EUR])),
        ("one account in two currencies", revalue_fields([held_at(), held_at(quantity="10000", book="60.00", currency="JPY")], [JPY_EUR, USD_EUR])),
        ("two balances at one rate, kept once", revalue_fields([held_at(), held_at(second, "10.00", "9.00")])),
        ("the second of two differs", revalue_fields([held_at(second, "10.00", "9.50"), held_at()])),
        ("the rate of a balance that does not differ is kept", revalue_fields([held_at(), yen | {"book": {"amount": "62.00", "currency": "EUR"}}], [JPY_EUR, USD_EUR])),
        ("unneeded rates are ignored", revalue_fields(rates=[{"from": "EUR", "to": "USD", "rate": "1.05"}, JPY_EUR, USD_EUR])),
        ("each value is rounded on its own", revalue_fields([held_at(quantity="0.01", book="0.00"), held_at(second, "0.01", "0.00")], [USD_EUR | {"rate": "0.5"}])),
        ("a tie, halfExpand by default", revalue_fields(rates=[USD_EUR | {"rate": "0.92005"}])),
        ("a tie, halfEven", revalue_fields(rates=[USD_EUR | {"rate": "0.92005"}], rounding="halfEven")),
        ("a tie on a negative value, floor", revalue_fields([held_at("liabilities:loan:usd", "-100.00", "-92.00")], [USD_EUR | {"rate": "0.92005"}], rounding="floor")),
        ("books of no decimals", revalue_fields([held_at(quantity="100.01", book="14000", reporting="JPY")], [{"from": "USD", "to": "JPY", "rate": "150.5"}])),
        ("a finer book: the difference is exact", revalue_fields([held_at(book="92.0001")])),
        ("a finer book that is its value", revalue_fields([held_at(book="95.0000")])),
        ("a finer quantity", revalue_fields([held_at(quantity="100.000001")])),
        ("a composite rate is kept whole", revalue_fields(rates=[{"from": "USD", "to": "EUR", "rate": "0.8", "quote": {"rate": "1.25", "inverted": True}, "asOf": "2025-01-01", "source": "x"}])),
        ("the other fields are a transaction's", revalue_fields(key="fx:2026-03:1", recorded="2026-04-01T09:00:00.000Z", description="March", metadata={"by": "ann"})),
        ("an empty description and metadata are none", revalue_fields(description="", metadata={})),
        ("an unknown mode with nothing to round", revalue_fields(rounding="nearest")),
        ("an unknown mode with something to round", revalue_fields(rates=[USD_EUR | {"rate": "0.92005"}], rounding="nearest")),
        ("rounding is null", revalue_fields(rounding=None)),
        ("rounding is a number", revalue_fields(rounding=2)),
        ("no balances", revalue_fields([])),
        ("balances that are no list", revalue_fields({})),
        ("rates that are no list", revalue_fields(rates=USD_EUR)),
        ("no rates field", without(revalue_fields(), "rates")),
        ("an unknown field", revalue_fields(pending={})),
        ("a follows", revalue_fields(follows={"kind": "reverses", "id": "x"})),
        ("no id", without(revalue_fields(), "id")),
        ("no effective", without(revalue_fields(), "effective")),
        ("no gain", without(revalue_fields(), "gain")),
        ("a gain that is no name", revalue_fields(gain="income:")),
        ("an effective that is no day, when nothing differs", revalue_fields(rates=[USD_EUR | {"rate": "0.92"}], effective="2026-02-30")),
        ("an empty key, when nothing differs", revalue_fields(rates=[USD_EUR | {"rate": "0.92"}], key="")),
        ("an empty id", revalue_fields(id="")),
    ]
    # one fault each, in the second balance
    ok = held_at(second, "10.00", "9.00")
    for name, item in (
        ("without quantity", without(ok, "quantity")),
        ("without book", without(ok, "book")),
        ("without both, as an unknown carrying spreads", {"account": second}),
        ("without account", without(ok, "account")),
        ("with another field", ok | {"currency": "USD"}),
        ("with an account that is no name", ok | {"account": "assets:"}),
        ("with a quantity that is no object", ok | {"quantity": "10.00"}),
        ("with a quantity of an unknown currency", ok | {"quantity": {"amount": "10.00", "currency": "XYZ"}}),
        ("with a book that is no object", ok | {"book": "9.00"}),
        ("with a quantity in the books' currency", held_at(second, "0.00", "9.00", "EUR")),
        ("with books of another currency", held_at(second, "10.00", "900", reporting="JPY")),
        ("on the gain account", held_at("income:fx", "10.00", "9.00")),
        ("the same account and currency again", held_at()),
    ):
        cases.append((f"the second balance {name}", revalue_fields([held_at(), item])))
    for name, rate in (
        ("a second rate for the same pair", USD_EUR),
        ("a second rate for the same pair, unneeded", None),
        ("a rate from a currency to itself", {"from": "EUR", "to": "EUR", "rate": "1"}),
        ("a rate of zero", {"from": "JPY", "to": "EUR", "rate": "0"}),
    ):
        rates = [USD_EUR, JPY_EUR, JPY_EUR] if rate is None else [USD_EUR, rate]
        cases.append((name, revalue_fields(rates=rates)))
    cases += [
        ("the second balance has no rate", revalue_fields([held_at(), yen])),
        ("the only rate is the other way round", revalue_fields(rates=[{"from": "EUR", "to": "USD", "rate": "1.05"}])),
        ("the only rate is to another currency", revalue_fields(rates=[{"from": "USD", "to": "JPY", "rate": "150"}])),
    ]
    return [builder_row(description, revaluation, fields) for description, fields in cases]


def random_revalue_rows(rng: random.Random, count: int) -> list:
    rows = []
    cents = lambda units: money_text(Fraction(units, 100), 2)
    for number in range(count):
        balances = []
        for at in range(rng.randrange(1, 5)):
            currency = rng.choice(("USD", "JPY", "KWD"))
            places = EXPONENT[currency]
            units = rng.choice((0, rng.randrange(-10**6, 10**6)))
            balances.append(held_at(
                f"assets:a{at}", money_text(Fraction(units, 10**places), places),
                cents(rng.randrange(-10**5, 10**5)), currency,
            ))
        rates = [
            {"from": currency, "to": "EUR", "rate": rng.choice(("0.95", "0.005", "2.5", "1/3", "0.92005", "1"))}
            for currency in ("USD", "JPY", "KWD")
        ]
        rng.shuffle(rates)
        fields = revalue_fields(balances, rates)
        if rng.random() < 0.7:
            fields["rounding"] = rng.choice(MODES)
        rows.append(builder_row(f"random {number}", revaluation, fields))
    return rows


def random_revalued_row(rng: random.Random, number: int) -> dict:
    """Purchases, sales at the average cost, revaluations from what is carried, and reversals."""
    journal = Journal(None, "EUR")
    posts = []
    cents = lambda units: money_text(Fraction(units, 100), 2)
    day = 1
    for step in range(rng.randrange(6, 18)):
        name = f"t{step}"
        day += rng.randrange(0, 3)
        on = f"2026-03-{day:02d}"
        choice = rng.choice(("buy", "buy", "sell", "revalue", "revalue", "reverse", "late"))
        account = rng.choice((USD_BANK, "liabilities:loan:usd"))
        held = journal.carrying(account, "USD")
        quantity = Fraction(held["quantity"]["amount"])
        plainly = {key: {k: of[k] for k in ("amount", "currency")} for key, of in held.items()}
        sign = 1 if account == USD_BANK else -1
        if choice == "sell" and quantity * sign > 0 and Fraction(held["book"]["amount"]) * sign >= 0:
            whole = int(quantity * sign * 100)
            part = cents(sign * (whole if rng.random() < 0.3 else rng.randrange(1, whole + 1)))
            # average_cost takes a quantity held: a debt is turned round and back
            of = {key: each | {"amount": each["amount"] if sign > 0 else negate_text(each["amount"])} for key, each in plainly.items()}
            sold_part = part if sign > 0 else negate_text(part)
            cost = average_cost(of, {"amount": sold_part, "currency": "USD"}, rng.choice(MODES))["amount"]
            cost = cost if sign > 0 else negate_text(cost)
            price = cents(sign * rng.randrange(1, 10000))
            data = tx(name, [
                at_cost(account, negate_text(part), negate_text(cost)), at_cost(TRADING, part, cost),
                leg(TRADING, negate_text(price)), leg("assets:bank:eur", price),
            ], effective=on)
        elif choice == "revalue":
            fields = revalue_fields(
                [{"account": account, **plainly}], [USD_EUR | {"rate": rng.choice(("0.9", "0.95", "0.92005"))}],
                id=name, effective=on, recorded="2026-03-01T09:00:00.000Z",
            )
            data = revaluation(fields)["transaction"]
            if data is None:
                continue
        elif choice == "reverse" and posts:
            data = undo(name, rng.choice(posts), effective=on)
        else:
            units = sign * rng.randrange(1, 10000)
            cost = cents(sign * rng.randrange(0, 10000))
            data = tx(name, [
                at_cost(account, cents(units), cost), at_cost(TRADING, cents(-units), negate_text(cost)),
                leg(TRADING, cost), leg("assets:bank:eur", negate_text(cost)),
            ], effective=f"2026-03-{rng.randrange(1, day + 1):02d}" if choice == "late" else on)
        if attempt(journal.post, data) == ("stored", name):
            posts.append(data)
    accounts = (USD_BANK, "liabilities:loan:usd", TRADING)
    ats = [{"effective": f"2026-03-{rng.randrange(1, day + 1):02d}"} for _ in range(3)]
    return book_row(f"random {number}", posts, carrying=[
        (account, "USD", *at) for account in accounts for at in ((), *((one,) for one in ats))
    ])


def build_revalue() -> str:
    return file_text(
        "ledger",
        "revalue",
        "Revaluation: what foreign balances are carried at, taken to their value.",
        provenance(),
        [
            {"op": "ledger.revalue", "description": "One case per row.", "rows": revalue_rows()},
            {"op": "ledger.revalue", "description": "Random balances.", "rows": random_revalue_rows(random.Random(SEED + 600), 150)},
        ],
    )


# Lots (ducat-523.9), from "Lots" in the design.

FIELDS = ("id", "effective", "recorded", "key", "follows", "pending", "description", "metadata", "residuals", "rates")


def required(data: dict, names: tuple, optional: tuple = ()) -> None:
    """The fields a builder takes: its own and those of a transaction."""
    if set(data) - {*names, *optional, *FIELDS}:
        raise Refused("type")
    if any(name not in data for name in names):
        raise Refused("type")


def account_name(value) -> str:
    if not isinstance(value, str):
        raise Refused("type")
    if not valid_account(value):
        raise Refused("range")
    return value


def money_json(value: Fraction, currency: str, scale: int) -> dict:
    out = money(value, currency, scale)
    del out["scale"]
    return out


def read_amount(data) -> tuple:
    """Money's currency, value and scale."""
    currency, value = read_money(data)
    check_currency(currency)
    return currency, value, max(EXPONENT[currency], decimals(data["amount"]))


def built(data: dict, legs: list) -> dict:
    """The transaction of the builder's other fields and these legs, with every rule it has."""
    out = {"version": 1, **{name: data[name] for name in FIELDS if name in data}, "legs": legs}
    read_transaction(out)
    return out


def posting(account, value, currency, scale, book=None, **mark) -> dict:
    out = {"account": account, "amount": money_json(value, currency, scale)}
    if book is not None:
        out["book"] = money_json(book[1], book[0], book[2])
    out.update(mark)
    return out


def buy(data: dict) -> dict:
    required(data, ("to", "from", "trading", "amount", "cost", "id", "effective"), ("lotMetadata",))
    to, source, trading = (account_name(data[name]) for name in ("to", "from", "trading"))
    currency, value, scale = read_amount(data["amount"])
    reporting, cost, cost_scale = read_amount(data["cost"])
    if value <= 0 or cost < 0 or reporting == currency or to in (source, trading):
        raise Refused("range")
    check_date(data["effective"])
    metadata = dict(read_metadata(data.get("lotMetadata", {})))
    metadata.setdefault("acquired", data["effective"])
    check_date(metadata["acquired"])
    legs = [
        posting(to, value, currency, scale, (reporting, cost, cost_scale), output={"metadata": metadata}),
        posting(trading, -value, currency, scale, (reporting, -cost, cost_scale)),
    ]
    if cost:
        legs += [posting(trading, cost, reporting, cost_scale), posting(source, -cost, reporting, cost_scale)]
    return {"transaction": built(data, legs)}


def lot_order(outputs, newest: bool) -> list:
    """The ids by the day of acquisition, ties in the order given."""
    if not isinstance(outputs, list):
        raise Refused("type")
    records = [read_output(item) for item in outputs]
    days = []
    for record in records:
        day = dict(record["metadata"]).get("acquired", record["effective"])
        check_date(day)
        days.append(day)
    # Python's sort keeps ties as given, reversed or not
    order = sorted(range(len(records)), key=lambda at: days[at], reverse=newest)
    return [records[at]["id"] for at in order]


def sell(data: dict) -> dict:
    required(data, ("lots", "amount", "to", "trading", "proceeds", "gain", "id", "effective"))
    if not isinstance(data["lots"], list):
        raise Refused("type")
    lots = [read_output(item) for item in data["lots"]]
    if not lots or len({lot["id"] for lot in lots}) != len(lots):
        raise Refused("range")
    account, currency = lots[0]["account"], lots[0]["currency"]
    for lot in lots:
        if lot["currency"] != currency:
            raise Refused("type")  # a CurrencyMismatchError, which is a TypeError
        if lot["account"] != account or lot["value"] < 0 or lot["book"] is None:
            raise Refused("range")
    reporting = lots[0]["book"][0]
    if any(lot["book"][0] != reporting for lot in lots):
        raise Refused("range")
    sold_currency, sold, sold_scale = read_amount(data["amount"])
    if sold_currency != currency:
        raise Refused("type")
    if sold <= 0 or sold > sum(lot["value"] for lot in lots):
        raise Refused("range")
    into, proceeds, proceeds_scale = read_amount(data["proceeds"])
    if into != reporting:
        raise Refused("type")
    if proceeds < 0:
        raise Refused("range")
    to, trading, gain_account = (account_name(data[name]) for name in ("to", "trading", "gain"))
    if account in (to, trading, gain_account):
        raise Refused("range")

    taken, total = [], Fraction(0)
    for lot in lots:
        taken.append(lot)
        total += lot["value"]
        if total >= sold:
            break
    legs = []
    for lot in taken:
        mark = {"id": lot["id"]}
        if lot["metadata"]:
            mark["metadata"] = dict(lot["metadata"])
        _, book, book_scale = lot["book"]
        legs.append(posting(account, -lot["value"], currency, lot["scale"], (reporting, -book, book_scale), spends=mark))
    cost = sum(lot["book"][1] for lot in taken)
    cost_scale = max(lot["book"][2] for lot in taken)
    rest = total - sold
    if rest:
        last = taken[-1]
        _, book, book_scale = last["book"]
        # the part sold of the last lot, cut toward zero at the decimals of its book
        units = int(book * 10**book_scale)
        part = units * (last["value"] - rest) / last["value"]
        kept = Fraction(units - math.floor(part), 10**book_scale)
        cost -= kept
        scale = max([sold_scale] + [lot["scale"] for lot in taken])
        metadata = dict(last["metadata"])
        metadata.setdefault("acquired", last["effective"])
        legs.append(posting(account, rest, currency, scale, (reporting, kept, book_scale), output={"metadata": metadata}))
    legs.append(posting(trading, sold, currency, sold_scale, (reporting, cost, cost_scale)))
    if cost:
        legs.append(posting(trading, -cost, reporting, cost_scale))
    gain = proceeds - cost
    gain_scale = max(cost_scale, proceeds_scale)
    if gain:
        legs.append(posting(gain_account, -gain, reporting, gain_scale))
    if proceeds:
        legs.append(posting(to, proceeds, reporting, proceeds_scale))
    return {
        "transaction": built(data, legs),
        "cost": money(cost, reporting, cost_scale),
        "gain": money(gain, reporting, gain_scale),
    }


def buy_fields(amount="10", cost="1000.00", identifier="buy", **more) -> dict:
    return {
        "to": SHARES, "from": CASH, "trading": TRADE,
        "amount": {"amount": amount, "currency": "USD"}, "cost": eur(cost),
        "id": identifier, "effective": "2026-03-01", **more,
    }


SHARES, CASH, TRADE, GAINS = "assets:shares", "assets:bank", "equity:trading", "income:gains"


def lot(name, amount="10.00", book="1000.00", acquired="2026-03-01", effective="2026-03-01", currency="USD", account=SHARES, reporting="EUR", **metadata) -> dict:
    if acquired is not None:
        metadata["acquired"] = acquired
    out = {"id": name, "account": account, "amount": {"amount": amount, "currency": currency}}
    if book is not None:
        out["book"] = {"amount": book, "currency": reporting}
    if metadata:
        out["metadata"] = metadata
    out["effective"] = effective
    return out


def sell_fields(lots, amount="4.00", proceeds="500.00", **more) -> dict:
    return {
        "lots": lots, "amount": {"amount": amount, "currency": "USD"},
        "to": CASH, "trading": TRADE, "proceeds": eur(proceeds), "gain": GAINS,
        "id": "sale", "effective": "2026-04-01", **more,
    }


def builder_row(description, function, fields) -> dict:
    return {"description": description, "fields": fields, "result": attempt(function, fields)}


def buy_rows() -> list:
    cases = [
        ("10 shares for 1,000.00", buy_fields()),
        ("received for nothing: no legs of the cost", buy_fields(cost="0.00")),
        ("the caller says when it was acquired", buy_fields(lotMetadata={"acquired": "2019-07-04", "price": "100"})),
        ("acquired after the day of the books", buy_fields(lotMetadata={"acquired": "2026-03-02"})),
        ("other metadata beside the day", buy_fields(lotMetadata={"ref": "T-1"})),
        ("the transaction has metadata of its own", buy_fields(metadata={"ref": "T-1"}, description="a purchase", key="k")),
        ("a hold", buy_fields(pending={})),
        ("18 decimals", buy_fields(amount="0.000000000000000001")),
        ("a cost finer than the currency", buy_fields(cost="0.0005")),
        ("a day of acquisition that is no date", buy_fields(lotMetadata={"acquired": "2026-02-29"})),
        ("an empty day of acquisition", buy_fields(lotMetadata={"acquired": ""})),
        ("lot metadata that is no text", buy_fields(lotMetadata={"price": 100})),
        ("an amount of zero", buy_fields(amount="0.00")),
        ("an amount below zero", buy_fields(amount="-10")),
        # no book of the other sign here: only the check of the amount refuses it
        ("an amount below zero, received for nothing", buy_fields(amount="-10", cost="0.00")),
        ("a cost below zero", buy_fields(cost="-0.01")),
        ("a cost in the currency of the amount", buy_fields() | {"cost": {"amount": "1000.00", "currency": "USD"}}),
        ("paid from the account that gets the lot", buy_fields() | {"from": SHARES}),
        ("trading is the account that gets the lot", buy_fields() | {"trading": SHARES}),
        # without legs of the cost, only the check of the account reads it
        ("an account that is not one, of a leg left out", buy_fields(cost="0.00") | {"from": "assets::bank"}),
        ("no account to pay, of a leg left out", without(buy_fields(cost="0.00"), "from")),
        ("an effective that is no date", buy_fields(effective="2026-13-01")),
        ("an effective that is no date, with its own day of acquisition", buy_fields(effective="2026-13-01", lotMetadata={"acquired": "2026-01-01"})),
        ("another field", buy_fields(price="100")),
    ]
    return [builder_row(name, buy, fields) for name, fields in cases]


def sell_rows() -> list:
    one = lot("a")
    two = [lot("a", "10.00", "1000.00"), lot("b", "10.00", "1200.00")]
    three = [*two, lot("c", "5.00", "700.00")]
    sevenths_of = lot("s", "7.00", "100.00")
    cases = [
        ("part of a lot, with a rest", sell_fields([one])),
        ("a whole lot, exactly", sell_fields([one], "10.00")),
        ("across two lots, with a rest of the second", sell_fields(three, "14.00", "1900.00")),
        ("two lots exactly, the third left alone", sell_fields(three, "20.00", "2500.00")),
        ("all of three lots", sell_fields(three, "25.00", "3000.00")),
        ("at a loss", sell_fields([one], "4.00", "300.00")),
        ("at cost: no leg of a gain", sell_fields([one], "4.00", "400.00")),
        ("for nothing: written off", sell_fields([one], "4.00", "0.00")),
        ("a lot received for nothing", sell_fields([lot("a", book="0.00")], "4.00", "50.00")),
        ("nothing for nothing", sell_fields([lot("a", book="0.00")], "4.00", "0.00")),
        ("a cost that does not divide is cut toward zero", sell_fields([sevenths_of], "1.00", "20.00")),
        ("six sevenths", sell_fields([sevenths_of], "6.00", "20.00")),
        ("a part so small that its cost is zero", sell_fields([lot("a", "10.00", "0.05")], "0.01", "1.00")),
        ("the rest is left a cost of zero", sell_fields([lot("a", "10.00", "0.00")], "9.99", "1.00")),
        ("weights of different scales", sell_fields([lot("a", "10", "1000.00")], "3.333", "400.00")),
        ("18 decimals", sell_fields([lot("a", "1.000000000000000000", "1000.00")], "0.000000000000000001", "1.00")),
        ("a book finer than the currency", sell_fields([lot("a", "3.00", "1.00000")], "1.00", "1.00")),
        ("lots of different decimals", sell_fields([lot("a", "1.000", "10.000"), lot("b", "2.00", "20.00")], "2.00", "25.0000")),
        ("a lot not reached does not set a scale", sell_fields([lot("a"), lot("b", "1.000000", "1.000000")])),
        ("the amount sets the scale of the rest", sell_fields([one], "4.000000")),
        ("a lot without a day of acquisition gives its rest its own effective", sell_fields([lot("a", acquired=None, effective="2025-05-05")])),
        ("a malformed day of acquisition is copied", sell_fields([lot("a", acquired="May 2025")])),
        ("an empty one is copied too", sell_fields([lot("a", acquired="")])),
        ("the lot keeps its other metadata", sell_fields([lot("a", price="100", ref="T-1")])),
        ("the transaction has metadata of its own", sell_fields([one], metadata={"ref": "S-1"}, description="a sale")),
        ("a hold", sell_fields([one], pending={})),
    ]
    good = lot("a")
    second = lambda **changes: [good, lot("b", **changes)]  # noqa: E731
    cases += [
        ("no lots", sell_fields([])),
        ("lots that are no list", sell_fields({})),
        ("more than the lots hold", sell_fields(two, "20.01")),
        ("one lot twice", sell_fields([good, lot("a")])),
        ("one lot twice, after what is needed", sell_fields([good, lot("b"), lot("b")])),
        ("a lot of another account, after what is needed", sell_fields(second(account="assets:other"))),
        ("a lot of another currency, after what is needed", sell_fields(second(currency="JPY"))),
        ("a lot without a book, after what is needed", sell_fields(second(book=None))),
        ("a position owed, after what is needed", sell_fields(second(amount="-10.00", book="-1000.00"))),
        ("books of two currencies", sell_fields(second(reporting="JPY"))),
        ("a lot of zero", sell_fields(second(amount="0.00", book="0.00"))),
        ("a lot with another field", sell_fields([good, lot("b") | {"spent": True}])),
        ("an amount of zero", sell_fields([good], "0.00")),
        ("an amount below zero", sell_fields([good], "-4.00")),
        ("an amount in another currency", sell_fields([good]) | {"amount": eur("4.00")}),
        ("proceeds below zero", sell_fields([good], proceeds="-0.01")),
        ("proceeds in another currency than the books", sell_fields([good]) | {"proceeds": {"amount": "500", "currency": "JPY"}}),
        ("proceeds in the currency of the lots", sell_fields([good]) | {"proceeds": {"amount": "500.00", "currency": "USD"}}),
        ("proceeds to the account of the lots", sell_fields([good], to=SHARES)),
        ("trading is the account of the lots", sell_fields([good], trading=SHARES)),
        ("the gain on the account of the lots", sell_fields([good], gain=SHARES)),
        # the leg of each is left out, so only the check of the account reads it
        ("proceeds of zero to an account that is not one", sell_fields([good], proceeds="0.00", to="assets::bank")),
        ("no gain and an account for it that is not one", sell_fields([good], "4.00", "400.00", gain="income::gains")),
        ("proceeds of zero to the account of the lots", sell_fields([good], proceeds="0.00", to=SHARES)),
        ("no gain, and the account of the lots for it", sell_fields([good], "4.00", "400.00", gain=SHARES)),
        ("an effective that is no date", sell_fields([good], effective="2026-13-01")),
        ("another field", sell_fields([good], price="1")),
        ("two gain accounts", sell_fields([good], loss="expenses:loss")),
    ]
    rows = [builder_row(name, sell, fields) for name, fields in cases]
    rng = random.Random(SEED + 600)
    for number in range(100):
        lots = []
        for at in range(rng.randrange(1, 6)):
            places = rng.choice((0, 2, 2, 3))
            units = rng.randrange(1, 40) * rng.choice((1, 10**places))
            fine = rng.choice((2, 2, 4))
            book = rng.choice((0, rng.randrange(1, 100_000)))
            lots.append(lot(
                f"r:{at}", money_text(Fraction(units, 10**places), places), money_text(Fraction(book, 10**fine), fine),
                acquired=rng.choice((None, f"2026-0{rng.randrange(1, 4)}-01")),
            ))
        held = sum(Fraction(item["amount"]["amount"]) for item in lots)
        thousandths = int(held * 1000)
        sold = Fraction(rng.choice((thousandths, rng.randrange(1, thousandths + 1))), 1000)
        cost = rng.choice((0, rng.randrange(1, 200_000)))
        rows.append(builder_row(f"random {number}", sell, sell_fields(lots, money_text(sold, 3), money_text(Fraction(cost, 100), 2))))
    return rows


def order_row(description, outputs, newest: bool) -> dict:
    return {"description": description, "outputs": outputs, "result": attempt(lot_order, outputs, newest)}


def order_rows(newest: bool) -> list:
    old, mid, new = (lot(name, acquired=day) for name, day in (("old", "2025-01-01"), ("mid", "2025-06-01"), ("new", "2026-01-01")))
    cases = [
        ("none", []),
        ("one", [mid]),
        ("by the day of acquisition", [mid, new, old]),
        ("the rest of an old lot stands last", [mid, new, lot("rest", "6.00", "600.00", acquired="2025-01-01", effective="2026-02-01")]),
        ("ties stay as given", [lot("b", acquired="2025-01-01"), mid, lot("a", acquired="2025-01-01"), lot("c", acquired="2025-01-01")]),
        ("effective where there is no day of acquisition", [mid, lot("e", acquired=None, effective="2025-03-01"), old]),
        ("the day of acquisition before effective", [mid, lot("x", acquired="2024-01-01", effective="2026-03-01")]),
        ("without books, of any account and currency", [mid, lot("y", "-1", None, acquired="2025-02-01", currency="JPY", account=CASH)]),
        ("the same output twice", [mid, old, mid]),
        ("a day that is no date", [old, lot("m", acquired="2025-6-1")]),
        ("a day that is no date, alone", [lot("m", acquired="2025-02-30")]),
        ("an empty day", [old, lot("m", acquired="")]),
        ("an output that is no object", [old, "b"]),
        ("outputs that are no list", {}),
    ]
    rows = [order_row(name, outputs, newest) for name, outputs in cases]
    rng = random.Random(SEED + 700 + newest)
    for number in range(30):
        outputs = [
            lot(f"r:{at}", acquired=rng.choice((None, f"2026-01-0{rng.randrange(1, 5)}")), effective=f"2026-01-0{rng.randrange(1, 5)}")
            for at in range(rng.randrange(2, 9))
        ]
        rows.append(order_row(f"random {number}", outputs, newest))
    return rows


# Reconciliation (ducat-523.10), from "Reconciliation" in the design.

ENTRY_FIELDS = {"id", "amount", "settled", "fee", "net", "rate", "date", "data"}


def read_entry(item) -> dict:
    """An entry: what it gave, its amounts with what is derived, and what it states."""
    if not isinstance(item, dict) or set(item) - ENTRY_FIELDS:
        raise Refused("type")
    identifier = item.get("id")
    if not isinstance(identifier, str):
        raise Refused("type")
    if identifier == "":
        raise Refused("range")
    if "amount" not in item:
        raise Refused("type")
    amounts = {name: read_amount(item[name]) for name in ("amount", "settled", "fee", "net") if name in item}
    if "date" in item and not isinstance(item["date"], str):
        raise Refused("type")
    charged = amounts["amount"]
    others = [amounts[name] for name in ("settled", "fee", "net") if name in amounts]
    currency = others[0][0] if others else charged[0]
    if any(other[0] != currency for other in others):
        raise Refused("range")
    settled, fee, net = (amounts.get(name) for name in ("settled", "fee", "net"))

    def joined(left, right, sign):
        return (currency, left[1] + sign * right[1], max(left[2], right[2]))

    if settled and fee and net:
        if settled[1] - fee[1] != net[1]:
            raise Refused("range")
    elif fee and net:
        settled = joined(fee, net, 1)
    elif settled and net:
        fee = joined(settled, net, -1)
    else:
        if settled is None:
            if charged[0] != currency:
                raise Refused("range")
            settled = charged
        if fee:
            net = joined(settled, fee, -1)
        elif net:
            fee = joined(settled, net, -1)
        else:
            fee, net = (currency, Fraction(0), EXPONENT[currency]), settled
    if settled[0] == charged[0]:
        if settled[1] != charged[1]:
            raise Refused("range")
    elif settled[1] * charged[1] < 0:
        raise Refused("range")
    rate = None
    if "rate" in item:
        rate = read_rate(item["rate"])
        if (rate["from"], rate["to"]) != (charged[0], settled[0]):
            raise Refused("range")
        if rate["from"] == rate["to"] and read_ratio(rate["rate"]) != 1:
            raise Refused("range")
    stated = {"amount"}
    if "settled" in item or ("fee" in item and "net" in item):
        stated.add("settled")
    if "fee" in item or "net" in item:
        stated |= {"fee", "net"}
    return {
        "id": identifier, "amount": charged, "settled": settled, "fee": fee, "net": net,
        "rate": rate, "stated": stated, "given": item,
    }


def echoed(entry: dict) -> dict:
    """An entry as it was given, its amounts written at their scales."""
    out = {}
    for name, value in entry["given"].items():
        if name in ("amount", "settled", "fee", "net"):
            currency, number, scale = read_amount(value)
            out[name] = money_json(number, currency, scale)
        else:
            out[name] = value
    return out


def differing(ours: dict, theirs: dict) -> list:
    fields = []
    for name in ("amount", "settled", "fee", "net"):
        if name not in ours["stated"] or name not in theirs["stated"]:
            continue
        (first, a, scale_a), (second, b, scale_b) = ours[name], theirs[name]
        if first == second and a == b:
            continue
        field = {"field": name, "ours": money_json(a, first, scale_a), "theirs": money_json(b, second, scale_b)}
        if first == second:
            field["difference"] = money_json(b - a, first, max(scale_a, scale_b))
        fields.append(field)
    return fields


def reconcile(data: dict) -> dict:
    if not isinstance(data["ours"], list) or not isinstance(data["theirs"], list):
        raise Refused("type")
    ours = [read_entry(item) for item in data["ours"]]
    theirs = [read_entry(item) for item in data["theirs"]]
    partner = [None] * len(theirs)
    taken = set()

    def same(a, b, amounts):
        return a["id"] == b["id"] and (not amounts or a["amount"][:2] == b["amount"][:2])

    # equal amounts first, then the rest; each entry of theirs takes the first one left
    for amounts in (True, False):
        for j, entry in enumerate(theirs):
            if partner[j] is not None:
                continue
            for i, candidate in enumerate(ours):
                if i not in taken and same(candidate, entry, amounts):
                    partner[j] = i
                    taken.add(i)
                    break
    matched, differences, only_theirs = [], [], []
    for j, entry in enumerate(theirs):
        if partner[j] is None:
            only_theirs.append(echoed(entry))
            continue
        other = ours[partner[j]]
        pair = {"ours": echoed(other), "theirs": echoed(entry)}
        fields = differing(other, entry)
        if fields:
            differences.append(pair | {"fields": fields})
        else:
            matched.append(pair)
    totals = {}
    for name in ("settled", "fee", "net"):
        sums = {}
        for entry in theirs:
            currency, value, scale = entry[name]
            before = sums.get(currency, (Fraction(0), 0))
            sums[currency] = (before[0] + value, max(before[1], scale))
        totals[name] = [money_json(value, currency, scale) for currency, (value, scale) in sums.items()]
    return {
        "matched": matched, "differences": differences,
        "onlyOurs": [echoed(entry) for i, entry in enumerate(ours) if i not in taken],
        "onlyTheirs": only_theirs, "totals": totals,
    }


ITEM_FIELDS = {"theirs", "from", "to", "fees", "trading", "ours", "difference"}
ITEM_HEADER = {"id", "effective", "recorded", "key", "description", "metadata"}


def settlement(data: dict) -> dict:
    """`settlement`, from its fields: the result's transaction or None."""
    if set(data) - ITEM_FIELDS - ITEM_HEADER:
        raise Refused("type")
    header = {name: value for name, value in data.items() if name in ITEM_HEADER}
    if "id" not in header or "effective" not in header:
        raise Refused("type")
    # the header's rules are a transaction's
    read_transaction({"version": 1, **header, "legs": [leg("assets:a", "1.00"), leg("assets:b", "-1.00")]})
    source = account_name(data.get("from"))
    target = account_name(data.get("to"))
    if "fees" not in data:
        raise Refused("type")
    fees = data["fees"]
    split = None
    if not isinstance(fees, str):
        if not isinstance(fees, list):
            raise Refused("type")
        split = []
        for item in fees:
            if not isinstance(item, dict) or set(item) - {"account", "amount"} or "amount" not in item:
                raise Refused("type")
            split.append((account_name(item.get("account")), read_amount(item["amount"])))
        named = [account for account, _ in split]
    else:
        named = [account_name(fees)]
    trading = account_name(data["trading"]) if "trading" in data else None
    difference = account_name(data["difference"]) if "difference" in data else None
    if ("ours" in data) != (difference is not None) or (trading is not None and difference is not None):
        raise Refused("type")
    others = named + ([difference] if difference else [])
    for alone in [source, target] + ([trading] if trading else []):
        if ([source, target, trading] + others).count(alone) != 1:
            raise Refused("range")
    if "theirs" not in data:
        raise Refused("type")
    theirs = read_entry(data["theirs"])
    ours = read_entry(data["ours"]) if "ours" in data else None
    currency, fee, fee_scale = theirs["fee"]
    if split is None:
        split = [(named[0], theirs["fee"])]
    elif any(amount[0] != currency for _, amount in split) or sum((a[1] for _, a in split), Fraction(0)) != fee:
        raise Refused("range")
    charged, settled, net = theirs["amount"], theirs["settled"], theirs["net"]
    legs = []

    def post(account, amount, sign):
        unit, value, scale = amount
        if value:
            legs.append(posting(account, sign * value, unit, scale))

    converted = settled[0] != charged[0]
    if ours is not None:
        if (
            ours["id"] != theirs["id"] or ours["amount"][:2] != charged[:2]
            or not converted or ours["settled"][0] != settled[0]
        ):
            raise Refused("range")
        post(source, ours["settled"], -1)
        gap = (settled[0], ours["settled"][1] - settled[1], max(ours["settled"][2], settled[2]))
        post(difference, gap, 1)
    elif not converted:
        post(source, settled, -1)
    elif trading is not None:
        post(source, charged, -1)
        post(trading, charged, 1)
        post(trading, settled, -1)
    else:
        raise Refused("range")
    for account, amount in split:
        post(account, amount, 1)
    post(target, net, 1)
    if not legs:
        return {"transaction": None}
    made = {"version": 1}
    made.update({name: value for name, value in header.items() if (name, value) not in (("description", ""), ("metadata", {}))})
    made["legs"] = legs
    if converted and theirs["rate"] is not None:
        made["rates"] = [theirs["rate"]]
    read_transaction(made)
    return {"transaction": made}


def of_usd(value: str) -> dict:
    return {"amount": value, "currency": "USD"}


def of_eur(value: str) -> dict:
    return {"amount": value, "currency": "EUR"}


def item(identifier="ch_1", amount="100.00", **more) -> dict:
    """An entry: a charge in dollars unless told otherwise."""
    return {"id": identifier, "amount": of_usd(amount), **more}


def settled_item(identifier="ch_1", amount="100.00", settled="92.00", fee="2.97", **more) -> dict:
    return item(identifier, amount, settled=of_eur(settled), fee=of_eur(fee), **more)


def euro(identifier="ch_1", amount="100.00", **more) -> dict:
    return {"id": identifier, "amount": of_eur(amount), **more}


USD_EUR_92 = {"from": "USD", "to": "EUR", "rate": "0.92"}
EUR_EUR = {"from": "EUR", "to": "EUR", "rate": "1"}


def reconcile_rows() -> list:
    rows = []

    def add(description, ours, theirs):
        data = {"ours": ours, "theirs": theirs}
        rows.append({"description": description, **data, "result": attempt(reconcile, data)})

    full = euro(fee=of_eur("2.90"), net=of_eur("97.10"))
    add("nothing on either side", [], [])
    add("a match of amount alone", [euro()], [euro()])
    add("books that don't know the fee don't differ", [euro()], [full])
    add("a report that states less", [full], [euro()])
    add("only ours", [euro()], [])
    add("only theirs", [], [full])
    add("another id is not matched by amount", [euro("a")], [euro("b")])
    add("ids are whole strings", [euro("ch_1"), euro("CH_1"), euro("ch_1 ")], [euro("ch_1 "), euro("ch_10")])
    for name in ("__proto__", "constructor", "toString", "hasOwnProperty"):
        add(f"the id {name} is an ordinary one", [euro(name), euro(name, "2.00")], [euro(name, "2.00"), euro("other")])
    add("an amount differs", [euro(amount="100.00")], [euro(amount="99.00")])
    add("an amount of another currency has no difference", [euro()], [item()])
    add("equal amounts at different scales", [euro(amount="100.0000")], [euro(amount="100.00")])
    add("the fee differs, and so does the net", [euro(fee=of_eur("2.00"))], [full])
    add("the net alone is stated as a fee and a net", [euro(net=of_eur("97.10"))], [full])
    add("the settled alone states no net", [settled_item(fee="0.00") | {"id": "x"}, item(settled=of_eur("92.00"))], [settled_item()])
    add("the settled differs", [item(settled=of_eur("92.10"))], [item(settled=of_eur("92.00"))])
    add("a fee left out beside a settled is no statement", [item(settled=of_eur("92.00"))], [settled_item()])
    add("a fee of zero that is given is a statement", [item(settled=of_eur("92.00"), fee=of_eur("0.00"))], [settled_item()])
    add("a settled that is the default is no statement", [euro(amount="100.00", net=of_eur("97.10"))], [item("ch_1", "100.00", settled=of_eur("97.00"), net=of_eur("94.00"))])
    add("fee and net give the settled, which is stated", [item(fee=of_eur("2.00"), net=of_eur("90.00"))], [item(settled=of_eur("93.00"))])
    add("settled and net give the fee", [item(settled=of_eur("92.00"), net=of_eur("89.00"))], [settled_item()])
    add("converted books against a report in the charge's currency", [settled_item()], [item()])
    add("fees in different currencies", [item(fee=of_usd("2.00"))], [settled_item()])
    add("a refund", [item("ch_1", "-100.00")], [item("ch_1", "-100.00", settled=of_eur("-92.00"), fee=of_eur("-2.00"))])
    add("a settled of zero against a charge", [item()], [item(settled=of_eur("0.00"), fee=of_eur("0.30"))])
    add("an amount of zero that is a fee", [euro(amount="0.00", fee=of_eur("2.00"))], [euro(amount="0.00", net=of_eur("-2.00"))])
    add("repeated ids pair by amount first, in the order given",
        [euro("a", "1.00"), euro("a", "2.00"), euro("a", "3.00"), euro("a", "2.00")],
        [euro("a", "2.00"), euro("a", "4.00"), euro("a", "2.00"), euro("a", "1.00")])
    add("a charge booked twice", [euro(), euro()], [euro()])
    add("a later entry of the same amount takes the first one left", [euro("a", "5.00")], [euro("a", "4.00"), euro("a", "5.00")])
    add("equal amounts with different fees pair in the order given",
        [euro(fee=of_eur("1.00")), euro(fee=of_eur("2.00"))], [euro(fee=of_eur("2.00")), euro(fee=of_eur("1.00"))])
    add("an equal amount at another scale is taken before an earlier one",
        [euro("a", "99.00"), euro("a", "100.0000")], [euro("a", "100.00")])
    add("totals in two currencies, one summing to zero",
        [], [euro("a", "5.00"), euro("b", "-5.00"), item("c", "3.00", settled=of_usd("3.00"), fee=of_usd("0.10")), euro("d", "0.0001")])
    add("date and data are kept and not compared",
        [euro(date="2026-03-01", data={"row": 1})], [euro(date="a week later", data=None)])
    add("rates are not compared", [settled_item(rate=USD_EUR_92)], [settled_item(rate=USD_EUR_92 | {"rate": "0.9"})])
    add("a rate from a currency to itself that is one", [euro(rate=EUR_EUR)], [euro(rate=EUR_EUR | {"rate": "1.000"})])
    add("a finer fee gives the derived net its scale", [euro(fee=of_eur("0.0050"))], [euro(net=of_eur("99.995"))])
    # one fault each, in the second entry
    good = euro("a")
    for name, bad in (
        ("that is no object", 5),
        ("with an unknown field", euro(fees=of_eur("1.00"))),
        ("without an id", without(euro(), "id")),
        ("with an id that is no string", euro() | {"id": 5}),
        ("with an empty id", euro("")),
        ("without an amount", without(euro(), "amount")),
        ("with an amount that is no object", euro() | {"amount": "1.00"}),
        ("with a settled of an unknown currency", euro(settled={"amount": "1.00", "currency": "XYZ"})),
        ("with a date that is no string", euro(date=5)),
        ("with all three that don't agree", euro(settled=of_eur("100.00"), fee=of_eur("2.00"), net=of_eur("99.00"))),
        ("with fee and net of two currencies", item(fee=of_eur("2.00"), net=of_usd("98.00"))),
        ("with settled and fee of two currencies", item(settled=of_eur("92.00"), fee=of_usd("2.00"))),
        ("with a fee alone in another currency than the amount", item(fee=of_eur("2.00"))),
        ("with a net alone in another currency than the amount", item(net=of_eur("90.00"))),
        ("with a settled that isn't the amount of its currency", euro(settled=of_eur("99.00"))),
        ("with fee and net that don't add up to the amount", euro(fee=of_eur("2.00"), net=of_eur("97.00"))),
        ("with a settled of the other sign", item(settled=of_eur("-92.00"))),
        ("with a derived settled of the other sign", item("b", "-100.00", fee=of_eur("2.00"), net=of_eur("90.00"))),
        ("with a rate to another currency", settled_item(rate={"from": "USD", "to": "JPY", "rate": "150"})),
        ("with a rate from another currency", settled_item(rate={"from": "GBP", "to": "EUR", "rate": "1.1"})),
        ("with a rate and no settled", item(rate=USD_EUR_92)),
        ("with a rate from a currency to itself that isn't one", euro(rate=EUR_EUR | {"rate": "1.01"})),
        ("with a rate of one of a currency that isn't its own", settled_item(rate=EUR_EUR)),
        ("with a rate of zero", settled_item(rate=USD_EUR_92 | {"rate": "0"})),
    ):
        add(f"the second of ours {name}", [good, bad], [])
        add(f"the second of theirs {name}", [], [good, bad])
    add("ours is no list", {}, [])
    add("theirs is no list", [], "x")
    return rows


def random_entry(rng: random.Random) -> dict:
    cents = lambda units: money_text(Fraction(units, 100), 2)
    identifier = rng.choice(("a", "b", "c", "__proto__"))
    units = rng.choice((-500, 100, 100, 200, 300, 0))
    if rng.random() < 0.6:
        entry = {"id": identifier, "amount": of_eur(cents(units))}
        settled, money = units, of_eur
    else:
        entry = {"id": identifier, "amount": of_usd(cents(units))}
        settled, money = (units * rng.choice((90, 92))) // 100, of_eur
    fee = rng.choice((0, 3, 30))
    given = rng.choice(((), ("settled",), ("fee",), ("net",), ("settled", "fee"), ("settled", "net"), ("fee", "net"), ("settled", "fee", "net")))
    if entry["amount"]["currency"] == "USD" and "settled" not in given and len(given) < 2:
        given = ("settled", *given)
    values = {"settled": settled, "fee": fee, "net": settled - fee}
    for name in given:
        entry[name] = money(cents(values[name]))
    return entry


def random_reconcile_rows(rng: random.Random, count: int) -> list:
    rows = []
    for number in range(count):
        data = {
            "ours": [random_entry(rng) for _ in range(rng.randrange(0, 7))],
            "theirs": [random_entry(rng) for _ in range(rng.randrange(0, 7))],
        }
        rows.append({"description": f"random {number}", **data, "result": attempt(reconcile, data)})
    return rows


def item_fields(theirs=None, **more) -> dict:
    return {
        "theirs": settled_item() if theirs is None else theirs,
        "from": "assets:receivable", "to": "assets:processor", "fees": "expenses:fees",
        "id": "po_1:txn_1", "effective": "2026-03-05", **more,
    }


def settlement_rows() -> list:
    trading, difference = "equity:trading:EUR-USD", "income:fx"
    plain = euro(fee=of_eur("2.90"))
    expected = item(settled=of_eur("92.10"))
    split = lambda *parts: [{"account": account, "amount": of_eur(value)} for account, value in parts]
    accepted = [
        ("one currency", item_fields(plain)),
        ("one currency, a refund with the fee given back", item_fields(euro(amount="-100.00", fee=of_eur("-2.90")))),
        ("one currency, no fee", item_fields(euro())),
        ("one currency, a fee that is all of it", item_fields(euro(net=of_eur("0.00")))),
        ("one currency, only a fee", item_fields(euro(amount="0.00", fee=of_eur("2.00")))),
        ("one currency with trading, which has no legs", item_fields(plain, trading=trading)),
        ("one currency, a rate of one is not kept", item_fields(euro(rate=EUR_EUR))),
        ("two currencies with trading", item_fields(trading=trading)),
        ("two currencies with trading and a rate", item_fields(settled_item(rate=USD_EUR_92), trading=trading)),
        ("two currencies with a difference", item_fields(ours=expected, difference=difference)),
        ("two currencies with a difference and a rate", item_fields(settled_item(rate=USD_EUR_92), ours=expected, difference=difference)),
        ("a difference the other way", item_fields(ours=item(settled=of_eur("91.90")), difference=difference)),
        ("no difference", item_fields(ours=item(settled=of_eur("92.00")), difference=difference)),
        ("a difference on an account of fees", item_fields(ours=expected, difference="expenses:fees")),
        ("our fee is read and not posted", item_fields(ours=item(settled=of_eur("92.10"), fee=of_eur("9.00")), difference=difference)),
        ("our amount at another scale", item_fields(ours=item("ch_1", "100.0000", settled=of_eur("92.10")), difference=difference)),
        ("a refund with trading", item_fields(settled_item("ch_1", "-100.00", "-92.00", "-2.97"), trading=trading)),
        ("a refund with a difference", item_fields(settled_item("ch_1", "-100.00", "-92.00", "0.00"), ours=item("ch_1", "-100.00", settled=of_eur("-92.10")), difference=difference)),
        ("a split fee", item_fields(trading=trading, fees=split(("expenses:fees", "2.50"), ("assets:vat", "0.47")))),
        ("an account twice among the fees", item_fields(trading=trading, fees=split(("expenses:fees", "2.50"), ("expenses:fees", "0.47")))),
        ("a fee of zero in the list", item_fields(trading=trading, fees=split(("expenses:fees", "2.97"), ("assets:vat", "0.00")))),
        ("parts of both signs", item_fields(trading=trading, fees=split(("expenses:fees", "3.00"), ("assets:vat", "-0.03")))),
        ("an empty list for a fee of zero", item_fields(euro(), fees=[])),
        ("a part at a finer scale", item_fields(trading=trading, fees=split(("expenses:fees", "2.9700")))),
        ("each leg keeps its scale", item_fields(item(settled=of_eur("92.0000"), net=of_eur("89.03")), trading=trading)),
        ("nothing to post", item_fields(euro(amount="0.00"))),
        ("a charge that settled to zero with no fee", item_fields(item(settled=of_eur("0.00")), trading=trading)),
        ("the other fields are a transaction's", item_fields(plain, key="txn_1", recorded="2026-03-05T09:00:00.000Z", description="payout", metadata={"payout": "po_1"})),
        ("an empty description and metadata are none", item_fields(plain, description="", metadata={})),
    ]
    refused = [
        ("two currencies with neither trading nor difference", item_fields()),
        ("ours without difference", item_fields(ours=expected)),
        ("difference without ours", item_fields(difference=difference)),
        ("ours beside trading", item_fields(ours=expected, trading=trading)),
        ("difference beside trading", item_fields(difference=difference, trading=trading)),
        ("both beside trading", item_fields(ours=expected, difference=difference, trading=trading)),
        ("ours of another id", item_fields(ours=item("ch_2", settled=of_eur("92.10")), difference=difference)),
        ("ours of another amount", item_fields(ours=item(amount="99.00", settled=of_eur("92.10")), difference=difference)),
        ("ours of another charge currency", item_fields(ours=euro(amount="100.00"), difference=difference)),
        ("ours settled in a third currency", item_fields(ours=item(settled={"amount": "90", "currency": "JPY"}), difference=difference)),
        ("ours settled in the charge's currency", item_fields(ours=item(), difference=difference)),
        ("a difference where nothing was converted", item_fields(euro(), ours=euro(), difference=difference)),
        ("from is to", item_fields(plain, to="assets:receivable")),
        ("from is the fee account", item_fields(plain, fees="assets:receivable")),
        ("to is the second fee account", item_fields(trading=trading, fees=split(("expenses:fees", "2.97"), ("assets:processor", "0.00")))),
        ("from is the second fee account", item_fields(trading=trading, fees=split(("expenses:fees", "2.97"), ("assets:receivable", "0.00")))),
        ("trading is the second fee account", item_fields(trading=trading, fees=split(("expenses:fees", "2.97"), (trading, "0.00")))),
        ("trading is from", item_fields(trading="assets:receivable")),
        ("trading is to", item_fields(trading="assets:processor")),
        ("trading is a fee account", item_fields(trading="expenses:fees")),
        ("trading is to, in one currency", item_fields(plain, trading="assets:processor")),
        ("difference is from", item_fields(ours=expected, difference="assets:receivable")),
        ("difference is to", item_fields(ours=expected, difference="assets:processor")),
        ("from is to with nothing to post", item_fields(euro(amount="0.00"), to="assets:receivable")),
        ("parts that don't add up", item_fields(trading=trading, fees=split(("expenses:fees", "2.50"), ("assets:vat", "0.46")))),
        ("a second part in another currency", item_fields(trading=trading, fees=split(("expenses:fees", "2.97")) + [{"account": "assets:vat", "amount": of_usd("0.00")}])),
        ("an empty list for a fee", item_fields(trading=trading, fees=[])),
        ("a second part that is no object", item_fields(fees=split(("expenses:fees", "2.97")) + [5])),
        ("a second part with an unknown field", item_fields(fees=split(("expenses:fees", "2.97")) + [{"account": "a", "amount": of_eur("0"), "on": "b"}])),
        ("a second part without an amount", item_fields(fees=split(("expenses:fees", "2.97")) + [{"account": "a"}])),
        ("a second part with a bad account", item_fields(trading=trading, fees=split(("expenses:fees", "2.97"), ("assets:", "0.00")))),
        ("fees that are a number", item_fields(fees=5)),
        ("no fees", without(item_fields(), "fees")),
        ("no fees and no fee", without(item_fields(euro()), "fees")),
        ("no theirs", without(item_fields(), "theirs")),
        ("theirs that breaks its own rules", item_fields(settled_item(settled="-92.00"), trading=trading)),
        ("ours that breaks its own rules", item_fields(ours=item(settled=of_eur("-1.00")), difference=difference)),
        ("no from", without(item_fields(), "from")),
        ("no to", without(item_fields(), "to")),
        ("a fee account that is no name, with no fee", item_fields(euro(), fees="assets:")),
        ("a trading that is no name", item_fields(plain, trading="equity:")),
        ("an unknown field", item_fields(fee="expenses:fees")),
        ("a follows", item_fields(follows={"kind": "reverses", "id": "x"})),
        ("rates", item_fields(rates=[])),
        ("no id", without(item_fields(), "id")),
        ("no effective", without(item_fields(), "effective")),
        ("an effective that is no day, with nothing to post", item_fields(euro(amount="0.00"), effective="2026-02-30")),
        ("an empty key, with nothing to post", item_fields(euro(amount="0.00"), key="")),
        ("an empty id", item_fields(plain, id="")),
    ]
    rows = [builder_row(description, settlement, fields) for description, fields in accepted + refused]
    # a row refused for another rule than its own would still look like a vector
    for number, row in enumerate(rows):
        if ("error" in row["result"]) != (number >= len(accepted)):
            sys.exit(f"ledger.settlement: {row['description']!r} gives {row['result']}")
    return rows


def random_settlement_rows(rng: random.Random, count: int) -> list:
    rows = []
    for number in range(count):
        theirs = random_entry(rng)
        fields = item_fields(theirs)
        if rng.random() < 0.5:
            fields["trading"] = "equity:trading"
        elif rng.random() < 0.5:
            ours = random_entry(rng)
            ours["id"], ours["amount"] = theirs["id"], theirs["amount"]
            fields["ours"], fields["difference"] = ours, "income:fx"
        rows.append(builder_row(f"random {number}", settlement, fields))
    return rows


# Invoicing (ducat-523.11), from "Invoicing (bead .11)" in the design.

INVOICE_HEADER = ("id", "effective", "recorded", "key", "description", "metadata")
INVOICE_FIELDS = set(INVOICE_HEADER) | {"as", "party", "net", "levies", "rounding"}


def read_invoice_header(data: dict) -> dict:
    """The header fields of the invoice's fields, with the header's rules."""
    if "id" not in data or "effective" not in data:
        raise Refused("type")
    if not isinstance(data["id"], str):
        raise Refused("type")
    if data["id"] == "":
        raise Refused("range")
    check_date(data["effective"])
    if "recorded" in data:
        check_instant(data["recorded"])
    if "key" in data:
        if not isinstance(data["key"], str):
            raise Refused("type")
        if data["key"] == "":
            raise Refused("range")
    if "description" in data and not isinstance(data["description"], str):
        raise Refused("type")
    if "metadata" in data:
        if not isinstance(data["metadata"], dict):
            raise Refused("type")
        if any(not isinstance(value, str) for value in data["metadata"].values()):
            raise Refused("type")
    return {name: data[name] for name in INVOICE_HEADER if name in data}


def invoice(data: dict) -> dict:
    """`invoice`: the transaction of an assessment on one side, or None, from its fields."""
    if not isinstance(data, dict):
        raise Refused("type")
    if set(data) - INVOICE_FIELDS - {"assessment"}:
        raise Refused("type")
    header = read_invoice_header(data)
    side = data.get("as")
    if not isinstance(side, str):
        raise Refused("type")
    if side not in ("seller", "buyer"):
        raise Refused("range")
    party = account_name(data.get("party"))
    net_option = data.get("net")
    if isinstance(net_option, str):
        single_net = account_name(net_option)
        net_map = None
    elif isinstance(net_option, dict):
        single_net = None
        net_map = net_option
    else:
        raise Refused("type")
    levies_map = data.get("levies")
    if not isinstance(levies_map, dict):
        raise Refused("type")
    rounding = account_name(data.get("rounding"))
    if "assessment" not in data:
        raise Refused("type")
    assessment = data["assessment"]
    if not isinstance(assessment, dict):
        raise Refused("type")

    lines_raw = assessment.get("lines")
    if not isinstance(lines_raw, list):
        raise Refused("type")
    lines = []
    for item in lines_raw:
        if not isinstance(item, dict):
            raise Refused("type")
        ident = item.get("id")
        if not isinstance(ident, str):
            raise Refused("type")
        if "net" not in item:
            raise Refused("type")
        currency, value, scale = read_amount(item["net"])
        lines.append((ident, currency, value, scale))

    totals_raw = assessment.get("totals")
    if not isinstance(totals_raw, list):
        raise Refused("type")
    totals = []
    for item in totals_raw:
        if not isinstance(item, dict):
            raise Refused("type")
        ident = item.get("id")
        if not isinstance(ident, str):
            raise Refused("type")
        if "amount" not in item or "residual" not in item:
            raise Refused("type")
        currency, amount, amount_scale = read_amount(item["amount"])
        residual_currency, residual = read_exact(item["residual"])
        totals.append((ident, currency, amount, amount_scale, residual_currency, residual))

    conversions_raw = assessment.get("conversions")
    if not isinstance(conversions_raw, list):
        raise Refused("type")
    rates, seen_rates = [], set()
    for item in conversions_raw:
        if not isinstance(item, dict):
            raise Refused("type")
        if "rate" not in item:
            raise Refused("type")
        rate = read_rate(item["rate"])
        if rate["from"] == rate["to"]:
            raise Refused("range")
        text = json.dumps(rate, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        if text not in seen_rates:
            seen_rates.add(text)
            rates.append(rate)

    if "net" not in assessment or "adjustment" not in assessment or "payable" not in assessment:
        raise Refused("type")
    net_currency, net_value, net_scale = read_amount(assessment["net"])
    adjustment_currency, adjustment, adjustment_scale = read_amount(assessment["adjustment"])
    payable_currency, payable, payable_scale = read_amount(assessment["payable"])

    net_legs = []
    if net_map is None:
        if lines:
            currency, total, scale = None, Fraction(0), 0
            for _, line_currency, line_value, line_scale in lines:
                if currency is None:
                    currency = line_currency
                elif line_currency != currency:
                    raise Refused("type")
                total += line_value
                scale = max(scale, line_scale)
            if total != 0:
                net_legs.append((single_net, currency, total, scale))
    else:
        sums = {}
        for ident, line_currency, line_value, line_scale in lines:
            if ident not in net_map:
                raise Refused("range")
            account = account_name(net_map[ident])
            if account not in sums:
                sums[account] = [line_currency, line_value, line_scale]
            else:
                held = sums[account]
                if held[0] != line_currency:
                    raise Refused("type")
                held[1] += line_value
                held[2] = max(held[2], line_scale)
        for account, (currency, value, scale) in sums.items():
            if value != 0:
                net_legs.append((account, currency, value, scale))

    levy_accounts = []
    for ident, _, _, _, _, _ in totals:
        if ident not in levies_map:
            raise Refused("range")
        levy_accounts.append(account_name(levies_map[ident]))

    sign = 1 if side == "seller" else -1
    legs = []
    if payable != 0:
        legs.append(posting(party, sign * payable, payable_currency, payable_scale))
    for account, currency, value, scale in net_legs:
        legs.append(posting(account, sign * -value, currency, scale))
    for index, (_, currency, amount, amount_scale, _, _) in enumerate(totals):
        if amount != 0:
            legs.append(posting(levy_accounts[index], sign * -amount, currency, amount_scale))
    if adjustment != 0:
        legs.append(posting(rounding, sign * -adjustment, adjustment_currency, adjustment_scale))
    notes = []
    for index, (_, _, _, _, residual_currency, residual) in enumerate(totals):
        if residual != 0:
            notes.append(note(levy_accounts[index], rounding, exact_text(sign * -residual), residual_currency))
    if not legs and not notes:
        return {"transaction": None}
    made = {"version": 1}
    made.update({
        name: value
        for name, value in header.items()
        if (name, value) not in (("description", ""), ("metadata", {}))
    })
    made["legs"] = legs
    if notes:
        made["residuals"] = notes
    if rates:
        made["rates"] = rates
    read_transaction(made)
    return {"transaction": made}


def of(currency: str, amount: str) -> dict:
    return {"amount": amount, "currency": currency}


def inv_line(ident: str, amount: str, currency: str = "EUR", **extra) -> dict:
    return {"id": ident, "net": of(currency, amount), **extra}


def inv_total(ident: str, amount: str, residual: str = "0/1", currency: str = "EUR",
              residual_currency: str | None = None, **extra) -> dict:
    return {
        "id": ident,
        "amount": of(currency, amount),
        "residual": {"amount": residual, "currency": residual_currency or currency},
        **extra,
    }


def inv_assessment(
    lines=None, totals=None, conversions=None,
    net="100.00", adjustment="0.00", payable="120.00", currency="EUR", **extra,
) -> dict:
    return {
        "lines": [inv_line("l1", "100.00", currency)] if lines is None else lines,
        "totals": [inv_total("vat", "20.00", currency=currency)] if totals is None else totals,
        "conversions": [] if conversions is None else conversions,
        "net": of(currency, net),
        "gross": of(currency, "0.00"),
        "adjustment": of(currency, adjustment),
        "payable": of(currency, payable),
        **extra,
    }


def inv_fields(a=None, **more) -> dict:
    if "conversions" in more and a is not None:
        a = a | {"conversions": more.pop("conversions")}
    fields = {
        "assessment": a,
        "as": "seller",
        "party": "assets:receivable",
        "net": "income:sales",
        "levies": {"vat": "liabilities:vat"},
        "rounding": "income:rounding",
        "id": "inv-1",
        "effective": "2026-03-01",
    }
    if a is None:
        fields.pop("assessment")
    fields.update(more)
    if fields.get("assessment") is None and "assessment" in fields:
        fields.pop("assessment")
    return fields


def rate_json(from_: str, to: str, rate: str, **info) -> dict:
    return {"from": from_, "to": to, "rate": rate, **info}


EUR_USD_INV = rate_json("EUR", "USD", "1.0837")


def invoice_rows() -> list:
    rows = []

    def ok(description, fields):
        result = attempt(invoice, fields)
        if "error" in result:
            sys.exit(f"ledger.invoice: accepted {description!r} gives {result}")
        rows.append({"description": description, "fields": fields, "result": result})

    def refused(description, fields, kind):
        result = attempt(invoice, fields)
        if result != {"error": kind}:
            sys.exit(f"ledger.invoice: refused {description!r} gives {result}, not {kind}")
        rows.append({"description": description, "fields": fields, "result": result})

    # A sale and a purchase, and the signs of every leg
    simple = inv_assessment()
    ok("a sale with one levy", inv_fields(simple))
    ok("a purchase negates every leg", inv_fields(simple, **{"as": "buyer"}))
    both = inv_assessment(
        lines=[inv_line("l1", "100.00"), inv_line("l2", "50.00")],
        totals=[inv_total("vat", "20.00", "1/200"), inv_total("duty", "0.50", "-1/100")],
        net="150.00", payable="170.50",
    )
    ok("a sale with two levies, their residuals noted on the rounding account", inv_fields(both, net="income:sales", levies={"vat": "liabilities:vat", "duty": "liabilities:duty"}))
    ok("a purchase with two levies, the notes negated", inv_fields(both, **{"as": "buyer"}, net="expenses:purchases", levies={"vat": "assets:vat", "duty": "assets:duty"}))
    cash = inv_assessment(lines=[inv_line("l1", "9.95")], totals=[inv_total("vat", "0.81", "-1/200")], net="9.95", adjustment="0.04", payable="10.80")
    ok("cash rounding is an ordinary leg", inv_fields(cash))
    ok("cash rounding on a purchase", inv_fields(cash, **{"as": "buyer"}))
    credit = inv_assessment(lines=[inv_line("l1", "-100.00")], totals=[inv_total("vat", "-20.00", "-1/200")], net="-100.00", payable="-120.00")
    ok("a credit note is the invoice negated", inv_fields(credit))

    # Zero legs are left out; notes alone; rates alone
    zero = inv_assessment(lines=[], totals=[], net="0.00", payable="0.00")
    ok("nothing to post", inv_fields(zero, levies={}))
    ok("nothing to post, an account each", inv_fields(zero, net={}, levies={}))
    lone_note = inv_assessment(lines=[inv_line("l1", "0.00")], totals=[inv_total("vat", "0.00", "1/100")], net="0.00", payable="0.00")
    ok("a note alone, with no leg", inv_fields(lone_note))
    ok("a note alone on a purchase", inv_fields(lone_note, **{"as": "buyer"}))
    neg_note = inv_assessment(lines=[inv_line("l1", "0.00")], totals=[inv_total("vat", "0.00", "-1/200")], net="0.00", payable="0.00")
    ok("a negative residual alone", inv_fields(neg_note))
    withheld = inv_assessment(lines=[inv_line("l1", "10.00")], totals=[inv_total("withholding", "-10.00")], net="10.00", payable="0.00")
    ok("a negative levy leaves out a zero party leg", inv_fields(withheld, levies={"withholding": "liabilities:withholding"}))
    no_net = inv_assessment(lines=[inv_line("l1", "0.00")], totals=[inv_total("vat", "20.00")], net="0.00", payable="20.00")
    ok("zero net leaves the net out", inv_fields(no_net))
    no_total_amount = inv_assessment(totals=[inv_total("vat", "0.00", "1/100")], net="100.00", payable="100.00")
    ok("a zero levy amount with a residual has no tax leg but its note", inv_fields(no_total_amount))
    ok("rates with nothing to post are left out", inv_fields(zero, conversions=[{"what": "threshold", "levy": "vat", "rate": EUR_USD_INV}], levies={}))

    # Shared accounts and coinciding accounts
    two_tax = inv_assessment(totals=[inv_total("vat", "20.00"), inv_total("duty", "5.00")], net="100.00", payable="125.00")
    ok("two levies on one account keep their legs", inv_fields(two_tax, levies={"vat": "liabilities:tax", "duty": "liabilities:tax"}))
    ok("party and net are one account", inv_fields(simple, party="income:sales"))
    ok("rounding is party and net", inv_fields(cash, party="income:sales", net="income:sales", rounding="income:sales"))
    ok("rounding is a levy account whose residual is zero", inv_fields(simple, rounding="liabilities:vat"))
    ok("rounding is a levy account with adjustment beside it", inv_fields(inv_assessment(adjustment="0.05", payable="120.05"), rounding="liabilities:vat", levies={"vat": "liabilities:vat"}))
    ok("all accounts may be one when no note is due", inv_fields(simple, party="books:one", net="books:one", levies={"vat": "books:one"}, rounding="books:one"))
    refused("rounding is the levy account that gets a note", inv_fields(both, net="income:sales", levies={"vat": "liabilities:vat", "duty": "liabilities:duty"}, rounding="liabilities:vat"), "range")
    shared_note = inv_assessment(lines=[inv_line("l1", "10.00")], totals=[inv_total("vat", "1.00", "1/100"), inv_total("duty", "2.00", "-1/200")], net="10.00", payable="13.00")
    ok("two levies on one account may share their notes", inv_fields(shared_note, levies={"vat": "liabilities:tax", "duty": "liabilities:tax"}))

    # Net accounts by line
    lines = [inv_line("l1", "10.00"), inv_line("l2", "20.00"), inv_line("l3", "-5.00"), inv_line("l4", "0.00")]
    many = inv_assessment(lines=lines, totals=[], net="25.00", payable="25.00")
    ok("line accounts sum in the order they appear, extra entries ignored",
       inv_fields(many, net={"l1": "income:sales", "l2": "income:sales", "l3": "income:refunds", "l4": "income:sales", "extra": 5}, levies={}))
    ok("line accounts at different scales keep the larger",
       inv_fields(inv_assessment(lines=[inv_line("a", "10.00"), inv_line("b", "2.500")], totals=[], net="12.500", payable="12.500"), net={"a": "income:sales", "b": "income:sales"}, levies={}))
    refused("a line without a net account", inv_fields(many, net={"l1": "income:sales", "l2": "income:sales", "l4": "income:sales"}, levies={}), "range")
    refused("a zero line without a net account", inv_fields(many, net={"l1": "income:sales", "l2": "income:sales", "l3": "income:refunds"}, levies={}), "range")
    zero_line = inv_assessment(lines=[inv_line("z", "0.00")], totals=[], net="0.00", payable="0.00")
    ok("a zero line still has its net account", inv_fields(zero_line, net={"z": "income:sales"}, levies={}))
    refused("a zero line with no net account", inv_fields(zero_line, net={}, levies={}), "range")
    refused("a levy total without an account, though zero", inv_fields(inv_assessment(lines=[], totals=[inv_total("vat", "0.00")], net="0.00", payable="0.00"), levies={}), "range")
    refused("a levy in no total has no account, which is allowed", inv_fields(simple, levies={"vat": "liabilities:vat"} | {"unused": 5}), None) if False else None
    ok("extra levy entries, even invalid ones, are not read", inv_fields(simple, levies={"vat": "liabilities:vat", "unused": 5}))
    refused("a levy total without its account", inv_fields(simple, levies={}), "range")
    weird = inv_assessment(lines=[inv_line("__proto__", "10.00"), inv_line("constructor", "20.00"), inv_line("toString", "-5.00")],
                           totals=[inv_total("__proto__", "1.00", "1/100"), inv_total("constructor", "2.00", "-1/200")], net="25.00", payable="28.00")
    ok("ids that are Object.prototype names are ordinary own properties",
       inv_fields(weird, net={"__proto__": "income:sales", "constructor": "income:sales", "toString": "income:refunds"},
                  levies={"__proto__": "liabilities:vat", "constructor": "liabilities:duty"}))
    refused("a levy whose mapping is inherited, not own", inv_fields(inv_assessment(totals=[inv_total("toString", "1.00")], net="1.00", payable="2.00"), levies={}), "range")
    refused("levies may not be one account", inv_fields(simple, levies="liabilities:vat"), "type")

    # The assessment's shape, and fields not read
    ignored = inv_assessment(rule=5, gross=None, extra={"x": 1})
    ignored["lines"][0]["netResidual"] = "not exact"
    ignored["lines"][0]["levies"] = 5
    ignored["lines"][0]["gross"] = None
    ignored["totals"][0]["base"] = 5
    ignored["totals"][0]["rate"] = None
    ignored["totals"][0]["exact"] = "no"
    ok("fields of the assessment that invoice does not read", inv_fields(ignored))
    refused("no assessment", inv_fields(), "type")
    refused("the assessment is no object", inv_fields(5), "type")
    refused("the assessment is an array", inv_fields([]), "type")
    refused("no lines", inv_fields(without(ignored, "lines")), "type")
    refused("lines that are no list", inv_fields(simple | {"lines": {}}), "type")
    refused("a line that is no object", inv_fields(inv_assessment(lines=[5], totals=[], net="0.00", payable="0.00")), "type")
    refused("a line without id", inv_fields(inv_assessment(lines=[{"net": of("EUR", "1.00")}], totals=[], net="1.00", payable="1.00")), "type")
    refused("a line id that is no string", inv_fields(inv_assessment(lines=[inv_line(5, "1.00")], totals=[], net="1.00", payable="1.00")), "type")
    refused("a line without net", inv_fields(inv_assessment(lines=[{"id": "l1"}], totals=[], net="1.00", payable="1.00")), "type")
    refused("a line net that is no Money", inv_fields(inv_assessment(lines=[{"id": "l1", "net": "1.00"}], totals=[], net="1.00", payable="1.00")), "type")
    refused("a line net of an unknown currency", inv_fields(inv_assessment(lines=[{"id": "l1", "net": of("XYZ", "1.00")}], totals=[], net="1.00", payable="1.00")), "range")
    refused("no totals", inv_fields(without(ignored, "totals")), "type")
    refused("totals that are no list", inv_fields(simple | {"totals": {}}), "type")
    refused("a total that is no object", inv_fields(inv_assessment(totals=[5], net="100.00", payable="100.00")), "type")
    refused("a total without id", inv_fields(inv_assessment(totals=[{"amount": of("EUR", "1.00"), "residual": {"amount": "0/1", "currency": "EUR"}}], net="100.00", payable="101.00")), "type")
    refused("a total id that is no string", inv_fields(inv_assessment(totals=[inv_total(5, "1.00")], net="100.00", payable="101.00")), "type")
    refused("a total without amount", inv_fields(inv_assessment(totals=[{"id": "vat", "residual": {"amount": "0/1", "currency": "EUR"}}], net="100.00", payable="101.00")), "type")
    refused("a total amount that is no Money", inv_fields(inv_assessment(totals=[{"id": "vat", "amount": "1.00", "residual": {"amount": "0/1", "currency": "EUR"}}], net="100.00", payable="101.00")), "type")
    refused("a total amount of an unknown currency", inv_fields(inv_assessment(totals=[{"id": "vat", "amount": of("XYZ", "1.00"), "residual": {"amount": "0/1", "currency": "EUR"}}], net="100.00", payable="101.00")), "range")
    refused("a total without residual", inv_fields(inv_assessment(totals=[{"id": "vat", "amount": of("EUR", "1.00")}], net="100.00", payable="101.00")), "type")
    refused("a total residual that is no ExactMoney", inv_fields(inv_assessment(totals=[{"id": "vat", "amount": of("EUR", "1.00"), "residual": "0/1"}], net="100.00", payable="101.00")), "type")
    refused("a total residual with a bad fraction", inv_fields(inv_assessment(totals=[inv_total("vat", "1.00", "1/0")], net="100.00", payable="101.00")), "range")
    refused("a total residual of an unknown currency", inv_fields(inv_assessment(totals=[inv_total("vat", "1.00", "0/1", residual_currency="XYZ")], net="100.00", payable="101.00")), "range")
    refused("no conversions", inv_fields(without(ignored, "conversions")), "type")
    refused("conversions that are no list", inv_fields(simple | {"conversions": {}}), "type")
    refused("a conversion that is no object", inv_fields(simple | {"conversions": [5]}), "type")
    refused("a conversion without a rate", inv_fields(simple | {"conversions": [{"what": "threshold"}]}), "type")
    refused("a rate that is no object", inv_fields(simple | {"conversions": [{"rate": 5}]}), "type")
    refused("a rate that is no Rate", inv_fields(simple | {"conversions": [{"rate": {"from": "EUR", "to": "USD"}}]}), "type")
    refused("a rate with an empty from", inv_fields(simple | {"conversions": [{"rate": rate_json("", "USD", "1.1")}]}), "range")
    refused("a rate with an empty to", inv_fields(simple | {"conversions": [{"rate": rate_json("EUR", "", "1.1")}]}), "range")
    refused("a rate of zero", inv_fields(simple | {"conversions": [{"rate": rate_json("EUR", "USD", "0")}]}), "range")
    refused("a rate from a currency to itself", inv_fields(simple | {"conversions": [{"rate": rate_json("EUR", "EUR", "1")}]}), "range")
    refused("a rate with a bad date", inv_fields(simple | {"conversions": [{"rate": rate_json("EUR", "USD", "1.1", asOf="2026-02-30")}]}), "range")
    refused("a rate with a derivedFrom that is no list", inv_fields(simple | {"conversions": [{"rate": rate_json("EUR", "USD", "1.1", derivedFrom={})}]}), "type")
    refused("no net of the assessment", inv_fields(without(ignored, "net")), "type")
    refused("the assessment's net is no Money", inv_fields(simple | {"net": "100.00"}), "type")
    refused("no adjustment", inv_fields(without(ignored, "adjustment")), "type")
    refused("the adjustment is no Money", inv_fields(simple | {"adjustment": 5}), "type")
    refused("no payable", inv_fields(without(ignored, "payable")), "type")
    refused("the payable is no Money", inv_fields(simple | {"payable": None}), "type")

    # The fields of the call
    refused("the fields are no object", 5, "type") if False else None
    refused("an unknown field", inv_fields(simple, extra=1), "type")
    refused("a follows", inv_fields(simple, follows={"kind": "reverses", "id": "x"}), "type")
    refused("a pending hold", inv_fields(simple, pending={}), "type")
    refused("residuals given directly", inv_fields(simple, residuals=[]), "type")
    refused("rates given directly", inv_fields(simple, rates=[]), "type")
    refused("no as", inv_fields(simple) | {"as": None}, "type")
    refused("an as that is no string", inv_fields(simple, **{"as": 5}), "type")
    refused("an as that is neither side", inv_fields(simple, **{"as": "other"}), "range")
    refused("an as that is empty", inv_fields(simple, **{"as": ""}), "range")
    refused("no party", inv_fields(simple) | {"party": None}, "type")
    refused("a party that is no account", inv_fields(simple, party="assets:"), "range")
    refused("no net", inv_fields(simple) | {"net": None}, "type")
    refused("a net that is a number", inv_fields(simple, net=5), "type")
    refused("a net that is an array", inv_fields(simple, net=[]), "type")
    refused("a net account that is no account", inv_fields(simple, net="income:"), "range")
    refused("a net account map value that is missing", inv_fields(simple, net={"other": "income:sales"}), "range")
    refused("a net account map value that is no account", inv_fields(simple, net={"l1": "income:"}), "range")
    refused("a net account map value that is no string", inv_fields(simple, net={"l1": 5}), "type")
    refused("no levies", inv_fields(simple) | {"levies": None}, "type")
    refused("a levies map value that is no account", inv_fields(simple, levies={"vat": "liabilities:"}), "range")
    refused("a levies map value that is no string", inv_fields(simple, levies={"vat": 5}), "type")
    refused("no rounding", inv_fields(simple) | {"rounding": None}, "type")
    refused("a rounding that is no account", inv_fields(simple, rounding="income:"), "range")
    refused("no id", inv_fields(simple) | {"id": None}, "type")
    refused("an id that is not a string", inv_fields(simple, id=1), "type")
    refused("an empty id", inv_fields(simple, id=""), "range")
    refused("no effective", inv_fields(simple) | {"effective": None}, "type")
    refused("an effective that is no day", inv_fields(simple, effective="2026-02-30"), "range")
    refused("a recorded that is no instant", inv_fields(simple, recorded="2026-03-01"), "range")
    refused("a description that is no string", inv_fields(simple, description=5), "type")
    refused("metadata that are no object", inv_fields(simple, metadata=5), "type")
    refused("a metadata value that is no string", inv_fields(simple, metadata={"a": 5}), "type")
    refused("an empty key, with nothing to post", inv_fields(zero, levies={}, key=""), "range")
    refused("a bad effective, with nothing to post", inv_fields(zero, levies={}, effective="today"), "range")
    refused("a bad net account, with nothing to post", inv_fields(zero, levies={}, net="income:"), "range")
    refused("a bad levies map, with nothing to post", inv_fields(zero, levies="x"), "type")
    refused("a bad rate, with nothing to post", inv_fields(zero, conversions=[{"rate": 5}], levies={}), "type")

    # Full header, empty strings and metadata
    ok("every other field is taken", inv_fields(simple, recorded="2026-03-01T09:00:00.000Z", key="inv:1", description="sale", metadata={"by": "ann"}))
    ok("an empty description and metadata are left out", inv_fields(simple, description="", metadata={}))
    ok("metadata keys such as __proto__ are ordinary", inv_fields(simple, metadata={"__proto__": "x"}))

    # Rates kept once, in first-use order
    conversions = [
        {"what": "threshold", "levy": "vat", "rate": EUR_USD_INV},
        {"what": "amount", "line": "l1", "name": "price", "from": of("EUR", "100.00"), "rate": EUR_USD_INV, "amount": of("USD", "108.37"), "residual": {"amount": "0/1", "currency": "USD"}},
        {"what": "threshold", "levy": "duty", "rate": rate_json("EUR", "JPY", "160", source="desk", asOf="2026-02-27", type="mid")},
        {"what": "bound", "levy": "vat", "bound": "min", "from": of("USD", "1.00"), "rate": rate_json("EUR", "USD", "1.0837"), "amount": of("EUR", "0.92"), "residual": {"amount": "0/1", "currency": "EUR"}},
    ]
    ok("rates are kept once each, in the order first used", inv_fields(simple, conversions=conversions))
    ok("a rate is written as its toJSON writes it",
       inv_fields(simple, conversions=[{"what": "threshold", "levy": "vat", "rate": rate_json("EUR", "USD", "1.0837", quote={"rate": "10837", "per": 10000}, source="x")}]))
    ok("a composite rate keeps its trail", inv_fields(simple, conversions=[{"what": "threshold", "levy": "vat", "rate": {
        "from": "EUR", "to": "JPY", "rate": "162.5568", "asOf": "2026-02-27", "availableAt": "2026-02-27T15:00:00.000Z",
        "validUntil": "2026-03-02", "type": "mid",
        "derivedFrom": [
            rate_json("EUR", "USD", "1.083712", source="desk", asOf="2026-02-27", type="mid", validUntil="2026-03-02"),
            rate_json("USD", "JPY", "150", source="board", asOf="2026-02-27", availableAt="2026-02-27T15:00:00.000Z", type="mid", quote={"rate": "15000", "per": 100}),
        ],
    }}]))
    ok("a rate's currencies are not checked against the assessment", inv_fields(simple, conversions=[{"what": "threshold", "levy": "vat", "rate": rate_json("AAA", "BBB", "2")}]))
    ok("two rates with the same text are one, whatever the key order", inv_fields(simple, conversions=[
        {"rate": {"from": "EUR", "to": "USD", "rate": "1.5"}},
        {"rate": {"rate": "1.5", "to": "USD", "from": "EUR"}},
    ]))

    # Hand-made assessments are trusted for arithmetic
    refused("an unbalanced assessment", inv_fields(simple | {"payable": of("EUR", "121.00")}), "range")
    refused("a purchase that is unbalanced", inv_fields(simple | {"payable": of("EUR", "121.00")}, **{"as": "buyer"}), "range")
    refused("lines in two currencies on one account", inv_fields(
        inv_assessment(lines=[inv_line("l1", "10.00"), inv_line("l2", "5.00", "USD")], totals=[], net="15.00", payable="0.00"),
        net={"l1": "income:sales", "l2": "income:sales"}, levies={}), "type")
    ok("lines in two currencies on different accounts balance in each", inv_fields(
        inv_assessment(lines=[inv_line("l1", "10.00"), inv_line("l2", "5.00", "USD")],
                       totals=[inv_total("usd", "-5.00", currency="USD")], net="10.00", payable="10.00"),
        net={"l1": "income:sales", "l2": "income:usd"}, levies={"usd": "income:usd-rounding"}, party="assets:receivable"))

    return rows


def build_statements() -> str:
    return file_text(
        "ledger",
        "statements",
        "Bank statement entries from camt.053 XML, MT940 text and OFX documents.",
        {
            "source": "python-decimal",
            "generator": {"name": "scripts/gen-ledger-vectors.py", "version": GENERATOR_VERSION},
            "method": "Independent XML, MT940, OFX, calendar and Decimal models from the statement design.",
            "data": {"iso4217": ISO4217_PUBLISHED},
        },
        [
            {"op": "ledger.parseCamt053", "description": "One case per row.", "rows": statement_rows()},
            {"op": "ledger.parseMt940", "description": "One case per row.", "rows": mt940_rows()},
            {"op": "ledger.parseOfx", "description": "One case per row.", "rows": ofx_rows()},
        ],
    )


def build_invoice() -> str:
    return file_text(
        "ledger",
        "invoice",
        "Invoicing: posting an assessment as a transaction.",
        provenance(),
        [{"op": "ledger.invoice", "description": "One case per row.", "rows": invoice_rows()}],
    )


def build_reconcile() -> str:
    return file_text(
        "ledger",
        "reconcile",
        "Reconciliation: what two lists of entries agree in, and the transaction that books one item.",
        provenance(),
        [
            {"op": "ledger.reconcile", "description": "One case per row.", "rows": reconcile_rows()},
            {"op": "ledger.reconcile", "description": "Random lists with repeated ids.", "rows": random_reconcile_rows(random.Random(SEED + 700), 200)},
            {"op": "ledger.settlement", "description": "One case per row.", "rows": settlement_rows()},
            {"op": "ledger.settlement", "description": "Random items.", "rows": random_settlement_rows(random.Random(SEED + 701), 150)},
        ],
    )


def build_lots() -> str:
    return file_text(
        "ledger",
        "lots",
        "Lots: buying, selling and the order of acquisition.",
        provenance(),
        [
            {"op": "ledger.buy", "description": "One case per row.", "rows": buy_rows()},
            {"op": "ledger.sell", "description": "One case per row.", "rows": sell_rows()},
            {"op": "ledger.oldestFirst", "description": "One case per row.", "rows": order_rows(False)},
            {"op": "ledger.newestFirst", "description": "One case per row.", "rows": order_rows(True)},
        ],
    )


def provenance() -> dict:
    return {
        "source": "python-fractions",
        "generator": {"name": "scripts/gen-ledger-vectors.py", "version": GENERATOR_VERSION},
        "method": "A journal model written from docs/explanation/ledger-design.md, sums in "
        "Python's Fraction.",
        "data": {"iso4217": ISO4217_PUBLISHED},
    }


def build() -> str:
    rng = random.Random(SEED)
    keyed = random.Random(SEED + 1)
    tables = [
        {"op": "ledger.journal", "description": "One rule or a few per row.", "rows": rule_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences with retries and refused posts.",
            "rows": [random_row(rng, number) for number in range(100)],
        },
        {"op": "ledger.journal", "description": "Keys and reversals.", "rows": key_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences with keys and reversals.",
            "rows": [keyed_row(keyed, number) for number in range(60)],
        },
        {"op": "ledger.journal", "description": "Residual notes and expectations.", "rows": residual_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences of notes and settlements.",
            "rows": [noted_row(random.Random(SEED + 2 + number), number) for number in range(60)],
        },
        {"op": "ledger.journal", "description": "The rates a transaction keeps.", "rows": rate_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences of exchanges, settlements and reversals.",
            "rows": [converted_row(random.Random(SEED + 100 + number), number) for number in range(40)],
        },
        {"op": "ledger.journal", "description": "Holds, captures, voids and expiries.", "rows": held_rows()},
        {"op": "ledger.journal", "description": "Floors.", "rows": floor_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences of holds, what resolves them and reversals, with floors.",
            "rows": [random_held_row(random.Random(SEED + 200 + number), number) for number in range(80)],
        },
        {"op": "ledger.journal", "description": "Outputs, spends and what is unspent.", "rows": output_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences of issues, spends, holds, what resolves them and reversals.",
            "rows": [random_output_row(random.Random(SEED + 300 + number), number) for number in range(80)],
        },
    ]
    tables += [
        {"op": "ledger.journal", "description": "Book values and carrying.", "rows": book_rows()},
        {"op": "ledger.journal", "description": "Outputs that carry books.", "rows": book_output_rows()},
        {"op": "ledger.journal", "description": "Legs that revalue, and carrying within bounds.", "rows": revaluing_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences of purchases, sales at the average cost, holds and reversals.",
            "rows": [random_book_row(random.Random(SEED + 400 + number), number) for number in range(60)],
        },
        {
            "op": "ledger.journal",
            "description": "Random sequences of purchases, sales, revaluations and reversals.",
            "rows": [random_revalued_row(random.Random(SEED + 500 + number), number) for number in range(40)],
        },
    ]
    return file_text(
        "ledger",
        "journal",
        "A journal: what it stores and refuses, its balances and its trial balance.",
        provenance(),
        tables,
    )


if __name__ == "__main__":
    write_or_check(
        {
            vector_path("ledger", "journal"): build(),
            vector_path("ledger", "commit"): build_commit(),
            vector_path("ledger", "settle"): build_settle(),
            vector_path("ledger", "exchange"): build_exchange(),
            vector_path("ledger", "select"): build_select(),
            vector_path("ledger", "book"): build_book(),
            vector_path("ledger", "lots"): build_lots(),
            vector_path("ledger", "revalue"): build_revalue(),
            vector_path("ledger", "reconcile"): build_reconcile(),
            vector_path("ledger", "invoice"): build_invoice(),
            vector_path("ledger", "statements"): build_statements(),
        },
        "python3 scripts/gen-ledger-vectors.py",
    )
