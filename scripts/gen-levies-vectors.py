#!/usr/bin/env python3
"""Reference vectors for ducat's levies, computed with Python's standard library from
docs/explanation/tax-design.md ("The rule", "The document", "The result", "Calculation and rounding
points", "The spread", "Tax-inclusive prices"), independently of ducat's TypeScript:

- a rule is read strictly: unknown fields and wrong types are one error, bad values another;
- for exclusive prices each levy, in the rule's order, is its base (the line's amounts and the
  rounded earlier levies named) times the percent, rounded per line with the rule's mode;
- for inclusive prices each levy is a multiple of the net, so the exact net is the gross over
  1 + the sum of the multiples; the net is rounded once, and the tax (gross less net) is spread
  over the line's levies: each exact value rounded half away from zero, then one step to each of
  those with the largest error in the direction of the difference, ties in the rule's order;
- a result's exact values are "numerator/denominator" strings of major units.

    spec/vectors/levies/rule.json
    spec/vectors/levies/assess.json

checked by test/spec.test.ts. Every rate here is an illustration.

Deterministic: regenerate with
    python3 scripts/gen-levies-vectors.py
and check that nothing changed with --check.
"""
import random
import re
import sys
from fractions import Fraction

sys.dont_write_bytecode = True  # no __pycache__ in scripts/
from spec_vectors import ISO4217_PUBLISHED, file_text, vector_path, write_or_check  # noqa: E402

SEED = 20261226
GENERATOR_VERSION = "1"
EXPONENT = {"EUR": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
DECIMAL = re.compile(r"([+-]?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?")
AMOUNT = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")
MODES = ("halfEven", "halfExpand", "halfTrunc", "expand", "trunc", "unnecessary")
MAX_SCALE = 1000
MAX_SAFE = 2**53 - 1


class Refused(Exception):
    def __init__(self, kind):
        super().__init__(kind)
        self.kind = kind


def wrong():
    return Refused("type")


def bad():
    return Refused("range")


# --- reading ------------------------------------------------------------------------------------


def obj(value, known):
    if not isinstance(value, dict):
        raise wrong()
    if any(name not in known for name in value):
        raise wrong()
    return value


def text(value):
    if not isinstance(value, str):
        raise wrong()
    return value


def array(value):
    if not isinstance(value, list):
        raise wrong()
    return value


def name_of(value):
    if text(value) == "":
        raise bad()
    return value


def whole(value, least, most):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise wrong()
    if value != int(value) or not least <= value <= most:
        raise bad()
    return int(value)


def decimal(source):
    match = DECIMAL.fullmatch(source)
    if not match:
        raise bad()
    sign, integer, fraction, exponent = match.groups()
    fraction, exponent = fraction or "", int(exponent or "0")
    if abs(exponent) > MAX_SCALE or len(fraction) - exponent > MAX_SCALE:
        raise bad()
    value = Fraction(int(integer + fraction)) * Fraction(10) ** (exponent - len(fraction))
    return -value if sign == "-" else value


def percent_value(source):
    parts = text(source).split("/")
    if len(parts) > 2:
        raise bad()
    value = decimal(parts[0])
    if len(parts) == 2:
        below = decimal(parts[1])
        if below == 0:
            raise bad()
        value /= below
    return value


def read_rule(data):
    obj(data, ("id", "currency", "prices", "amounts", "levies", "rounding"))
    if "id" in data:
        name_of(data["id"])
    currency = text(data.get("currency"))
    if currency not in EXPONENT:
        raise bad()
    prices = text(data.get("prices"))
    if prices not in ("exclusive", "inclusive"):
        raise bad()
    amounts = ["price"]
    if "amounts" in data:
        amounts = [name_of(name) for name in array(data["amounts"])]
        if not amounts:
            raise bad()
    if len(set(amounts)) != len(amounts):
        raise bad()
    if prices == "inclusive" and len(amounts) > 1:
        raise bad()
    names = list(amounts)
    levies = []
    for entry in array(data.get("levies")):
        obj(entry, ("id", "rate", "base"))
        identifier = name_of(entry.get("id"))
        if identifier in names:
            raise bad()
        if "rate" not in entry:
            raise bad()
        rate = obj(entry["rate"], ("percent",))
        if "percent" not in rate:
            raise bad()
        factor = percent_value(rate["percent"]) / 100
        base = amounts
        if "base" in entry:
            base = [name_of(name) for name in array(entry["base"])]
            if not base or len(set(base)) != len(base) or any(name not in names for name in base):
                raise bad()
        if prices == "inclusive" and amounts[0] not in base:
            raise bad()
        names.append(identifier)
        levies.append({"id": identifier, "rate": {"percent": rate["percent"]}, "factor": factor, "base": base})
    rounding = obj(data.get("rounding"), ("level", "scale", "increment", "mode"))
    if text(rounding.get("level")) != "line":
        raise bad()
    scale = whole(rounding["scale"], 0, MAX_SCALE) if "scale" in rounding else EXPONENT[currency]
    increment = whole(rounding["increment"], 1, MAX_SAFE) if "increment" in rounding else 1
    mode = text(rounding["mode"]) if "mode" in rounding else "halfExpand"
    if mode not in MODES:
        raise bad()
    return {
        "id": data.get("id"),
        "currency": currency,
        "prices": prices,
        "amounts": amounts,
        "levies": levies,
        "scale": scale,
        "increment": increment,
        "step": Fraction(increment, 10**scale),
        "mode": mode,
    }


def read_amount(data):
    obj(data, ("amount", "currency"))
    amount, currency = text(data["amount"]), text(data["currency"])
    assert AMOUNT.fullmatch(amount) and currency in EXPONENT, "vectors hold Money only as Money"
    return Fraction(amount), currency


def read_document(data, rule):
    obj(data, ("lines",))
    ids = [levy["id"] for levy in rule["levies"]]
    lines, seen = [], set()
    for entry in array(data.get("lines")):
        obj(entry, ("id", "amounts", "levies"))
        identifier = name_of(entry.get("id"))
        if identifier in seen:
            raise bad()
        seen.add(identifier)
        if "amounts" not in entry:
            raise bad()
        given = entry["amounts"]
        if not isinstance(given, dict):
            raise wrong()
        if any(name not in rule["amounts"] for name in given) or any(name not in given for name in rule["amounts"]):
            raise bad()
        amounts = {}
        for name in rule["amounts"]:
            value, currency = read_amount(given[name])
            if currency != rule["currency"] or (value / rule["step"]).denominator != 1:
                raise bad()
            amounts[name] = value
        if "levies" not in entry:
            raise bad()
        named = [text(name) for name in array(entry["levies"])]
        if len(set(named)) != len(named) or any(name not in ids for name in named):
            raise bad()
        lines.append({"id": identifier, "amounts": amounts, "named": set(named)})
    return lines


# --- rounding -----------------------------------------------------------------------------------


def round_steps(exact, step, mode):
    """exact rounded to a multiple of step."""
    quotient = abs(exact) / step
    count, rest = divmod(quotient.numerator, quotient.denominator)
    if rest:
        twice = 2 * rest
        if mode == "unnecessary":
            raise Refused("rounding")
        up = {
            "expand": True,
            "trunc": False,
            "halfExpand": twice >= quotient.denominator,
            "halfTrunc": twice > quotient.denominator,
            "halfEven": twice > quotient.denominator or (twice == quotient.denominator and count % 2 == 1),
        }[mode]
        count += up
    value = count * step
    return -value if exact < 0 else value


def spread(exacts, total, step):
    """The cells of one group: they sum to total."""
    cells = [round_steps(value, step, "halfExpand") for value in exacts]
    difference = total - sum(cells, Fraction(0))
    steps = difference / step
    assert steps.denominator == 1
    steps = int(steps)
    if steps:
        sign = 1 if steps > 0 else -1
        # largest error in that direction first; sorted() is stable, so ties keep their order
        order = sorted(range(len(cells)), key=lambda i: -sign * (exacts[i] - cells[i]))
        chosen = order[: abs(steps)]
        assert len(chosen) == abs(steps) and all(sign * (exacts[i] - cells[i]) > 0 for i in chosen)
        for i in chosen:
            cells[i] += sign * step
    assert sum(cells, Fraction(0)) == total
    assert all(abs(cell - value) < step for cell, value in zip(cells, exacts))
    return cells


# --- assessing ----------------------------------------------------------------------------------


def money(value, rule):
    scale = rule["scale"]
    units = value * 10**scale
    assert units.denominator == 1
    units = units.numerator
    digits = str(abs(units)).rjust(scale + 1, "0")
    if scale:
        digits = f"{digits[:-scale]}.{digits[-scale:]}"
    return {"amount": ("-" if units < 0 else "") + digits, "currency": rule["currency"]}


def ratio_text(value):
    return f"{value.numerator}/{value.denominator}"


def assess_line(line, rule):
    amounts, named = line["amounts"], line["named"]
    levies = [levy for levy in rule["levies"] if levy["id"] in named]
    zero = Fraction(0)
    if rule["prices"] == "exclusive":
        rounded, cells = {}, []
        for levy in levies:
            base = sum((amounts[n] if n in amounts else rounded.get(n, zero) for n in levy["base"]), zero)
            exact = base * levy["factor"]
            rounded[levy["id"]] = round_steps(exact, rule["step"], rule["mode"])
            cells.append((levy, base, exact, rounded[levy["id"]]))
        net = sum(amounts.values(), zero)
        net_residual = zero
        gross = net + sum((cell[3] for cell in cells), zero)
    else:
        (gross,) = amounts.values()
        price = rule["amounts"][0]
        multiple = {}
        for levy in levies:
            on = sum((Fraction(1) if n == price else multiple.get(n, zero) for n in levy["base"]), zero)
            multiple[levy["id"]] = on * levy["factor"]
        divisor = 1 + sum(multiple.values(), zero)
        if divisor <= 0:
            raise bad()
        exact_net = gross / divisor
        rounded_net = round_steps(exact_net, rule["step"], rule["mode"])
        exacts = [exact_net * multiple[levy["id"]] for levy in levies]
        values = spread(exacts, gross - rounded_net, rule["step"])
        net = gross - sum(values, zero)
        assert net == rounded_net
        net_residual = exact_net - net
        rounded = {levy["id"]: value for levy, value in zip(levies, values)}
        cells = []
        for levy, exact, value in zip(levies, exacts, values):
            base = sum((net if n == price else rounded.get(n, zero) for n in levy["base"]), zero)
            cells.append((levy, base, exact, value))
    assert net + sum((cell[3] for cell in cells), zero) == gross
    return net, net_residual, cells, gross


def assess(rule_data, document):
    rule = read_rule(rule_data)
    lines = read_document(document, rule)
    zero = Fraction(0)
    result_lines, sums = [], {}
    net_total = gross_total = zero
    for line in lines:
        net, net_residual, cells, gross = assess_line(line, rule)
        net_total += net
        gross_total += gross
        written = []
        for levy, base, exact, value in cells:
            total = sums.setdefault(levy["id"], [zero, zero, zero])
            total[0] += base
            total[1] += exact
            total[2] += value
            written.append(
                {
                    "id": levy["id"],
                    "base": money(base, rule),
                    "rate": levy["rate"],
                    "exact": ratio_text(exact),
                    "amount": money(value, rule),
                    "residual": ratio_text(exact - value),
                }
            )
        result_lines.append(
            {
                "id": line["id"],
                "net": money(net, rule),
                "netResidual": ratio_text(net_residual),
                "levies": written,
                "gross": money(gross, rule),
            }
        )
    totals = [
        {
            "id": levy["id"],
            "rate": levy["rate"],
            "base": money(sums[levy["id"]][0], rule),
            "exact": ratio_text(sums[levy["id"]][1]),
            "amount": money(sums[levy["id"]][2], rule),
            "residual": ratio_text(sums[levy["id"]][1] - sums[levy["id"]][2]),
        }
        for levy in rule["levies"]
        if levy["id"] in sums
    ]
    assert net_total + sum((value[2] for value in sums.values()), zero) == gross_total
    result = {} if rule["id"] is None else {"rule": rule["id"]}
    result.update(lines=result_lines, totals=totals, net=money(net_total, rule), gross=money(gross_total, rule))
    return result


def attempt(function, *arguments):
    try:
        return function(*arguments)
    except Refused as refused:
        return {"error": refused.kind}


# --- the rows -----------------------------------------------------------------------------------


def levy(identifier, percent, base=None):
    out = {"id": identifier, "rate": {"percent": percent}}
    if base is not None:
        out["base"] = base
    return out


def rule(levies, prices="exclusive", currency="EUR", amounts=None, identifier=None, **rounding):
    out = {} if identifier is None else {"id": identifier}
    out.update(currency=currency, prices=prices)
    if amounts is not None:
        out["amounts"] = amounts
    out.update(levies=levies, rounding={"level": "line", **rounding})
    return out


def line(identifier, levies, currency="EUR", **amounts):
    return {
        "id": identifier,
        "amounts": {name: {"amount": value, "currency": currency} for name, value in amounts.items()},
        "levies": levies,
    }


def doc(*lines):
    return {"lines": list(lines)}


def assess_rows():
    ab = [levy("a", "5"), levy("b", "10", ["price", "a"])]
    vat = [levy("vat", "20", ["price", "discount"])]
    rows = [
        ("two levies, the second on the first", rule(ab), doc(line("1", ["a", "b"], price="19.99"))),
        ("the same, inclusive", rule(ab, "inclusive"), doc(line("1", ["a", "b"], price="23.09"))),
        ("a credit mirrors", rule(ab), doc(line("1", ["a", "b"], price="-19.99"))),
        (
            "discount before tax",
            rule(vat, amounts=["price", "discount"]),
            doc(line("1", ["vat"], price="100", discount="-10")),
        ),
        (
            "discount after tax",
            rule([levy("vat", "20", ["price"])], amounts=["price", "discount"]),
            doc(line("1", ["vat"], price="100", discount="-10")),
        ),
        ("an earlier levy the line doesn't name is zero in the base", rule(ab), doc(line("1", ["b"], price="10"))),
        (
            "the line's order is not the order of calculation",
            rule(ab, identifier="order"),
            doc(line("1", ["b", "a"], price="10")),
        ),
        ("no lines", rule(ab), doc()),
        ("no levies", rule([]), doc(line("1", [], price="10"))),
        ("inclusive, no levies", rule([], "inclusive"), doc(line("1", [], price="10"))),
        (
            "totals only for levies named, at zero for zero lines",
            rule(ab),
            doc(line("1", ["b"], price="0"), line("2", [], price="5")),
        ),
        (
            "two lines, two rates",
            rule([levy("standard", "19"), levy("reduced", "7")]),
            doc(line("1", ["standard"], price="1.07"), line("2", ["reduced"], price="1.07")),
        ),
        ("a ratio percent", rule([levy("third", "1/3")]), doc(line("1", ["third"], price="100"))),
        ("a ratio of decimals", rule([levy("r", "-2.5/0.75")], "inclusive"), doc(line("1", ["r"], price="100"))),
        ("an exponent", rule([levy("e", "1.9e1")]), doc(line("1", ["e"], price="1.07"))),
        (
            "a negative percent reduces",
            rule([levy("vat", "20"), levy("withholding", "-15", ["price"])]),
            doc(line("1", ["vat", "withholding"], price="200")),
        ),
        (
            "mixed signs, inclusive",
            rule([levy("up", "50"), levy("down", "-49.9"), levy("on", "33", ["price", "up"])], "inclusive"),
            doc(line("1", ["up", "down", "on"], price="0.07"), line("2", ["up", "down", "on"], price="-0.07")),
        ),
        (
            "a tie in the spread goes to the earlier levy",
            rule([levy("a", "10", ["price"]), levy("b", "10", ["price"])], "inclusive"),
            doc(line("1", ["a", "b"], price="1.00")),
        ),
        (
            "amounts written with more decimals",
            rule([levy("vat", "20")]),
            doc(line("1", ["vat"], price="10.000")),
        ),
        (
            "an amount that is no multiple of the step",
            rule([levy("vat", "20")]),
            doc(line("1", ["vat"], price="10.001")),
        ),
        (
            "cash steps",
            rule([levy("vat", "8.1")], increment=5),
            doc(line("1", ["vat"], price="9.95")),
        ),
        (
            "an amount off the increment",
            rule([levy("vat", "8.1")], increment=5),
            doc(line("1", ["vat"], price="9.99")),
        ),
        (
            "a scale of 4",
            rule([levy("vat", "19")], scale=4),
            doc(line("1", ["vat"], price="1.07")),
        ),
        (
            "a scale of 0",
            rule([levy("vat", "19")], scale=0),
            doc(line("1", ["vat"], price="107")),
        ),
        (
            "beyond 2^53",
            rule(ab, "inclusive"),
            doc(line("1", ["a", "b"], price="123456789012345678901234567.89")),
        ),
        (
            "names that JavaScript objects have",
            rule(
                [levy("constructor", "5", ["__proto__"]), levy("toString", "5", ["constructor", "__proto__"])],
                amounts=["__proto__"],
            ),
            {
                "lines": [
                    {
                        "id": "__proto__",
                        "amounts": {"__proto__": {"amount": "10", "currency": "EUR"}},
                        "levies": ["constructor", "toString"],
                    }
                ]
            },
        ),
    ]
    one = line("1", ["a"], price="10")
    for description, document in (
        ("no lines list", {}),
        ("lines not a list", {"lines": {}}),
        ("rates are not built", {"lines": [], "rates": []}),
        ("a line that is no object", {"lines": [1]}),
        ("a line without an id", {"lines": [{"amounts": one["amounts"], "levies": []}]}),
        ("an empty line id", doc(dict(one, id=""))),
        ("a line id twice", doc(one, one)),
        ("a line without amounts", {"lines": [{"id": "1", "levies": []}]}),
        ("amounts null", doc(dict(one, amounts=None))),
        ("a missing amount", doc(dict(one, amounts={}))),
        ("an unknown amount", doc(line("1", ["a"], price="10", freight="1"))),
        ("an amount in another currency", doc(line("1", ["a"], currency="USD", price="10"))),
        ("a line without levies", {"lines": [{"id": "1", "amounts": one["amounts"]}]}),
        ("levies null", doc(dict(one, levies=None))),
        ("levies not a list", doc(dict(one, levies="a"))),
        ("an unknown levy", doc(dict(one, levies=["z"]))),
        ("a levy named twice", doc(dict(one, levies=["a", "a"]))),
        ("a levy that is no string", doc(dict(one, levies=[1]))),
        ("quantity is not built", doc(dict(one, quantity={"kg": "1"}))),
        ("consignment is not built", doc(dict(one, consignment="c"))),
    ):
        rows.append((description, rule(ab), document))
    for mode in MODES:
        for prices in ("exclusive", "inclusive"):
            for sign in ("", "-"):
                rows.append(
                    (
                        f"{mode}, {prices}, a tie {sign}",
                        rule([levy("vat", "25")], prices, mode=mode),
                        doc(line("1", ["vat"], price=f"{sign}0.10")),
                    )
                )
        rows.append(
            (
                f"{mode}, inclusive with two levies",
                rule(ab, "inclusive", mode=mode),
                doc(line("1", ["a", "b"], price="10.00")),
            )
        )
    for percent in ("-100", "-150"):
        rows.append(
            (
                f"inclusive, divisor at {percent}",
                rule([levy("all", percent)], "inclusive"),
                doc(line("1", ["all"], price="10")),
            )
        )
    rows.append(
        (
            "inclusive, a divisor of zero only for the line that names both",
            rule([levy("a", "-50"), levy("b", "-50", ["price"])], "inclusive"),
            doc(line("1", ["a"], price="10"), line("2", ["a", "b"], price="10")),
        )
    )
    return rows


PERCENTS = (
    "0", "5", "7.7", "10", "19", "20", "25", "33", "100", "250", "-5", "-10", "-49.9",
    "1/3", "2/3", "-1/7", "100/3", "0.001", "12.5", "1/997", "8.875",
)  # fmt: skip


def random_row(generator, number):
    currency = generator.choice(("EUR", "EUR", "JPY", "KWD", "CLF"))
    prices = generator.choice(("exclusive", "inclusive"))
    amounts = ["price"]
    if prices == "exclusive" and generator.random() < 0.4:
        amounts = ["price", "freight", "discount"][: generator.randint(2, 3)]
    levies, names = [], list(amounts)
    for index in range(generator.randint(1, 5)):
        base = None
        if generator.random() < 0.7:
            base = generator.sample(names, generator.randint(1, len(names)))
            if prices == "inclusive" and "price" not in base:
                base.append("price")
        identifier = f"l{index}"
        levies.append(levy(identifier, generator.choice(PERCENTS), base))
        names.append(identifier)
    rounding = {}
    if generator.random() < 0.8:
        rounding["mode"] = generator.choice(MODES[:5])
    scale = EXPONENT[currency]
    if generator.random() < 0.2:
        scale = generator.choice((0, 2, 4))
        rounding["scale"] = scale
    increment = 1
    if generator.random() < 0.2:
        increment = generator.choice((5, 25, 50))
        rounding["increment"] = increment
    size = generator.choice((10, 1000, 10**6, 10**20))
    lines = []
    for index in range(generator.randint(1, 4)):
        values = {}
        for name in amounts:
            units = generator.randint(-size, size) * increment
            digits = str(abs(units)).rjust(scale + 1, "0")
            if scale:
                digits = f"{digits[:-scale]}.{digits[-scale:]}"
            values[name] = ("-" if units < 0 else "") + digits
        named = [entry["id"] for entry in levies if generator.random() < 0.8]
        lines.append(line(str(index), named, currency=currency, **values))
    return (
        f"random {number}",
        rule(levies, prices, currency, None if amounts == ["price"] else amounts, **rounding),
        doc(*lines),
    )


def rule_rows():
    good = rule([levy("a", "5"), levy("b", "10", ["price", "a"])], identifier="r")

    def change(**fields):
        return {**good, **fields}

    def without(name):
        return {key: value for key, value in good.items() if key != name}

    def levies(*entries):
        return change(levies=list(entries))

    def rounding(**fields):
        return change(rounding={"level": "line", **fields})

    rows = [
        ("a good rule", good),
        ("no levies is a rule", change(levies=[])),
        ("all of the rounding", rounding(scale=4, increment=25, mode="halfEven")),
        ("a scale of 1000", rounding(scale=1000)),
        ("the largest increment", rounding(increment=MAX_SAFE)),
        ("not an object", []),
        ("null", None),
        ("a string", "{}"),
        ("an unknown field", change(other=1)),
        ("payable is not built", change(payable={})),
        ("no currency", without("currency")),
        ("currency null", change(currency=None)),
        ("an unknown currency", change(currency="XXZ")),
        ("no prices", without("prices")),
        ("unknown prices", change(prices="gross")),
        ("an empty id", change(id="")),
        ("an id that is no string", change(id=1)),
        ("amounts empty", change(amounts=[])),
        ("amounts not a list", change(amounts="price")),
        ("an empty amount name", change(amounts=["price", ""])),
        ("an amount twice", change(amounts=["price", "price"])),
        ("an amount that is no string", change(amounts=[1])),
        ("two amounts with inclusive prices", change(prices="inclusive", amounts=["price", "freight"])),
        # each with nothing else wrong: no levy to name a missing amount, and a scale of its own
        ("amounts empty, and no levies", change(amounts=[], levies=[])),
        ("an amount twice, and no levies", change(amounts=["price", "price"], levies=[])),
        ("an unknown currency, with a scale", {**rounding(scale=2), "currency": "XXZ"}),
        ("no levies list", without("levies")),
        ("levies null", change(levies=None)),
        ("a levy that is no object", levies(1)),
        ("a levy without an id", levies({"rate": {"percent": "1"}})),
        ("an empty levy id", levies(levy("", "1"))),
        ("a levy id twice", levies(levy("a", "1"), levy("a", "2"))),
        ("a levy named as an amount", levies(levy("price", "1"))),
        ("a levy without a rate", levies({"id": "a"})),
        ("a rate null", levies({"id": "a", "rate": None})),
        ("a rate without a kind", levies({"id": "a", "rate": {}})),
        ("a rate that is a string", levies({"id": "a", "rate": "5"})),
        ("a base empty", levies(levy("a", "1", []))),
        ("a base name twice", levies(levy("a", "1", ["price", "price"]))),
        ("a base naming nothing", levies(levy("a", "1", ["freight"]))),
        ("a base naming itself", levies(levy("a", "1", ["a"]))),
        ("a base naming a later levy", levies(levy("a", "1", ["b"]), levy("b", "1"))),
        ("a base not a list", levies(levy("a", "1", "price"))),
        ("a base without the amount, inclusive", {**levies(levy("a", "1"), levy("b", "1", ["a"])), "prices": "inclusive"}),
        ("no rounding", without("rounding")),
        ("rounding null", change(rounding=None)),
        ("no level", change(rounding={})),
        ("level rate is not built", change(rounding={"level": "rate"})),
        ("level document is not built", change(rounding={"level": "document"})),
        ("a level that is no string", change(rounding={"level": 1})),
        ("a scale below zero", rounding(scale=-1)),
        ("a scale above 1000", rounding(scale=1001)),
        ("a scale with a fraction", rounding(scale=1.5)),
        ("a scale as a string", rounding(scale="2")),
        ("a scale null", rounding(scale=None)),
        ("an increment of zero", rounding(increment=0)),
        ("an increment beyond 2^53", rounding(increment=2**53)),
        ("an increment as a string", rounding(increment="5")),
        ("an unknown mode", rounding(mode="up")),
        ("a mode that is no string", rounding(mode=1)),
        ("an unknown rounding field", rounding(currency="EUR")),
        ("a levy's rounding is not built", levies({**levy("a", "1"), "rounding": {"level": "line"}})),
    ]
    rows += [(f"the mode {mode}", rounding(mode=mode)) for mode in ("ceil", "floor", "halfCeil", "halfFloor")]
    rows += [
        (f"{name} is not built", levies({**levy("a", "1"), name: value}))
        for name, value in (("when", []), ("min", {}), ("max", {}))
    ]
    rows += [
        (f"a rate of {name} is not built", levies({"id": "a", "rate": {name: value}}))
        for name, value in (("perUnit", {}), ("sum", []), ("greatest", []), ("least", []))
    ]
    percents = (
        "0", "-0", "+5", "007", "7.70", "1e3", "1E-3", "2e+2", "1e1000", "1e-1000", "1/3", "-1/-3", "+1.5/2e1",
        "0/5", "", " 5", "5 ", "5\n", "5%", ".5", "5.", "0x10", "1_000", "1,5", "NaN", "Infinity", "--5",
        "1/0", "1/0.0", "1/", "/3", "1/2/3", "1 / 3", "\u0665", "\uff15", "1e1001", "1e-1001",
        "0." + "0" * 1000 + "1", "0." + "0" * 999 + "1", "1" * 1200,
    )  # fmt: skip
    for percent in percents:
        label = percent if len(percent) < 20 else f"{percent[:6]}... ({len(percent)} characters)"
        rows.append((f"percent {label!r}", levies(levy("a", percent))))
    rows += [("a percent that is a number", levies(levy("a", 5))), ("a percent null", levies(levy("a", None)))]
    rows.append(("a rate with a second kind", levies({"id": "a", "rate": {"percent": "1", "sum": []}})))
    return rows


def main():
    rules = [
        {"description": description, "rule": data, "result": attempt(lambda d: (read_rule(d), "ok")[1], data)}
        for description, data in rule_rows()
    ]
    generator = random.Random(SEED)
    cases = assess_rows() + [random_row(generator, number) for number in range(150)]
    assessed = [
        {"description": description, "rule": data, "document": document, "result": attempt(assess, data, document)}
        for description, data, document in cases
    ]
    texts = {}
    for name, description, operation, rows in (
        ("rule", "What levyRule accepts and refuses.", "levies.levyRule", rules),
        ("assess", "Percent levies on documents, rounded per line.", "levies.assess", assessed),
    ):
        texts[vector_path("levies", name)] = file_text(
            "levies",
            name,
            description,
            {
                "source": "python-fractions",
                "generator": {"name": "scripts/gen-levies-vectors.py", "version": GENERATOR_VERSION},
                "method": "A model written from docs/explanation/tax-design.md, in Python's Fraction.",
                "data": {"iso4217": ISO4217_PUBLISHED},
            },
            [{"op": operation, "rows": rows}],
        )
    write_or_check(texts, "python3 scripts/gen-levies-vectors.py")


if __name__ == "__main__":
    main()
