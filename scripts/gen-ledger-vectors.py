#!/usr/bin/env python3
"""Reference vectors for ducat's ledger journal, computed with Python's standard library from
docs/explanation/ledger-design.md ("Accounts, balances and the journal", "Idempotency"),
independently of ducat's TypeScript:

- a journal takes transactions one by one. It applies the rules of a transaction (accounts are
  non-empty segments joined by ':' with no ECMAScript white space at a segment's ends; no zero leg;
  each currency sums to zero; a real date and, if there, a real instant), then idempotency by id
  (the same content is a duplicate, other content is refused), then `recorded` (required, and not
  before the last stored), then the chart (every account typed by the longest prefix of whole
  segments), and stores all of it or nothing;
- a balance sums the legs of an account and everything under it, in the transactions that the
  `effective` and `recorded` bounds include, per currency in the order the currencies first appear
  among those legs, and is signed by the type of the account asked for;
- the trial balance has a row per account and currency, sorted by UTF-16 code units, the net in
  `debit` or `credit`, and totals per currency.

    spec/vectors/ledger/journal.json

checked by test/spec.test.ts.

Deterministic: regenerate with
    python3 scripts/gen-ledger-vectors.py
and check that nothing changed with --check.
"""
import datetime
import json
import random
import re
import sys
from fractions import Fraction

sys.dont_write_bytecode = True  # no __pycache__ in scripts/
from spec_vectors import ISO4217_PUBLISHED, file_text, vector_path, write_or_check  # noqa: E402

SEED = 20261226
GENERATOR_VERSION = "1"
EXPONENT = {"EUR": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
# ECMAScript's WhiteSpace and LineTerminator, which String.prototype.trim removes
WHITE_SPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
AMOUNT = re.compile(r"-?[0-9]+(?:\.[0-9]+)?", re.ASCII)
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


def read_transaction(data: dict) -> dict:
    """A transaction's JSON form, with every rule a transaction has."""
    check_date(data["effective"])
    if "recorded" in data:
        check_instant(data["recorded"])
    if data["id"] == "" or not data["legs"]:
        raise Refused("range")
    legs, sums = [], {}
    for leg in data["legs"]:
        account, text, currency = leg["account"], leg["amount"]["amount"], leg["amount"]["currency"]
        assert AMOUNT.fullmatch(text), text
        value = Fraction(text)
        if not valid_account(account) or value == 0:
            raise Refused("range")
        scale = max(EXPONENT[currency], len(text.partition(".")[2]))
        legs.append((account, currency, value, scale))
        sums[currency] = sums.get(currency, 0) + value
    if any(sums.values()):
        raise Refused("range")
    return {
        "id": data["id"],
        "effective": data["effective"],
        "recorded": data.get("recorded"),
        "content": (
            data["effective"],
            data.get("description", ""),
            tuple(sorted(data.get("metadata", {}).items())),
            tuple((account, currency, value) for account, currency, value, _ in legs),
        ),
        "legs": legs,
    }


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
    def __init__(self, chart=None):
        self.chart = dict(DEFAULT_CHART)
        for name, entry in (chart or {}).items():
            self.chart[name] = entry["type"]
        self.stored = []
        self.by_id = {}

    def type_of(self, account: str):
        parts = account.split(":")
        for length in range(len(parts), 0, -1):
            prefix = ":".join(parts[:length])
            if prefix in self.chart:
                return self.chart[prefix]
        return None

    def post(self, data: dict) -> str:
        transaction = read_transaction(data)
        before = self.by_id.get(transaction["id"])
        if before is not None:
            if before["content"] != transaction["content"]:
                raise Refused("key")
            return "duplicate"
        if transaction["recorded"] is None:
            raise Refused("range")
        if self.stored and transaction["recorded"] < self.stored[-1]["recorded"]:
            raise Refused("recorded")
        if any(self.type_of(leg[0]) is None for leg in transaction["legs"]):
            raise Refused("account")
        self.stored.append(transaction)
        self.by_id[transaction["id"]] = transaction
        return "stored"

    def legs(self, at: dict):
        if set(at) - {"effective", "recorded"}:
            raise Refused("type")
        if "effective" in at:
            check_date(at["effective"])
        if "recorded" in at:
            check_instant(at["recorded"])
        for transaction in self.stored:
            if "effective" in at and transaction["effective"] > at["effective"]:
                continue
            if "recorded" in at and transaction["recorded"] > at["recorded"]:
                continue
            yield from transaction["legs"]

    def balance(self, account: str, at: dict) -> list:
        if not valid_account(account):
            raise Refused("range")
        kind = self.type_of(account)
        if kind is None:
            raise Refused("range")
        legs = list(self.legs(at))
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


def row(description, posts, balances=(), trials=({},), chart=None):
    """Runs the posts and then the queries on the model, and returns the vector's row."""
    journal = Journal(chart)
    outcomes = []
    for data in posts:
        outcome = attempt(journal.post, data)
        outcomes.append(outcome if isinstance(outcome, str) else outcome["error"])
    out = {"description": description}
    if chart is not None:
        out["chart"] = chart
    queries = [{"account": account, **at} for account, at in balances]
    out.update(
        post=list(posts),
        outcomes=outcomes,
        stored=[transaction["id"] for transaction in journal.stored],
        lastRecorded=journal.stored[-1]["recorded"] if journal.stored else None,
        balanceQueries=queries,
        balances=[attempt(journal.balance, account, at) for account, at in balances],
        trialQueries=[dict(at) for at in trials],
        trialBalances=[attempt(journal.trial_balance, at) for at in trials],
    )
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


def build() -> str:
    rng = random.Random(SEED)
    tables = [
        {"op": "ledger.journal", "description": "One rule or a few per row.", "rows": rule_rows()},
        {
            "op": "ledger.journal",
            "description": "Random sequences with retries and refused posts.",
            "rows": [random_row(rng, number) for number in range(100)],
        },
    ]
    return file_text(
        "ledger",
        "journal",
        "A journal: what it stores and refuses, its balances and its trial balance.",
        {
            "source": "python-fractions",
            "generator": {"name": "scripts/gen-ledger-vectors.py", "version": GENERATOR_VERSION},
            "method": "A journal model written from docs/explanation/ledger-design.md, sums in "
            "Python's Fraction.",
            "data": {"iso4217": ISO4217_PUBLISHED},
        },
        tables,
    )


if __name__ == "__main__":
    write_or_check({vector_path("ledger", "journal"): build()}, "python3 scripts/gen-ledger-vectors.py")
