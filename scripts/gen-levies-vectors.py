#!/usr/bin/env python3
"""Reference vectors for ducat's levies, computed with Python's standard library from
docs/explanation/tax-design.md ("The rule", "The document", "The result", "Calculation and rounding
points", "The spread", "Tax-inclusive prices"), independently of ducat's TypeScript:

- a rule is read strictly: unknown fields and wrong types are one error, bad values another;
- for exclusive prices each levy, in the rule's order and those at level document last, is its
  base (the line's amounts and the rounded earlier levies named) times the percent, rounded per
  line, per levy over the lines, or once for all levies at level document;
- for inclusive prices each levy is a multiple of the net, so the exact net is the gross over
  1 + the sum of the multiples; lines with the same set of levies are a group (a line each at
  level line), whose net is rounded once and whose tax is gross less net;
- a sum rounded over several cells is spread: each exact value rounded half away from zero, then
  one step to each of those with the largest error in the direction of the difference, ties by
  line and then the rule's order;
- the payable is the gross rounded once more, and the adjustment the difference;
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
GENERATOR_VERSION = "2"
EXPONENT = {"CHF": 2, "EUR": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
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
    obj(data, ("id", "currency", "prices", "amounts", "levies", "rounding", "payable"))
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
        obj(entry, ("id", "rate", "base", "rounding"))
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
    rounding = read_rounding(data.get("rounding"), currency)
    for entry, one in zip(data["levies"], levies):
        one["rounding"] = rounding
        if "rounding" in entry:
            own = read_rounding(entry["rounding"], currency)
            if prices == "inclusive":
                raise bad()
            if (own["step"] / rounding["step"]).denominator != 1:
                raise bad()
            one["rounding"] = own
    together = [one for one in levies if one["rounding"]["level"] == "document"]
    if together:
        first = together[0]["rounding"]
        if any((one["rounding"]["step"], one["rounding"]["mode"]) != (first["step"], first["mode"]) for one in together):
            raise bad()
        late = {one["id"] for one in together}
        if any(late.intersection(one["base"]) for one in levies):
            raise bad()
    payable = None
    if "payable" in data:
        payable = read_rounding(data["payable"], currency, level=False)
    return {
        "id": data.get("id"),
        "currency": currency,
        "prices": prices,
        "amounts": amounts,
        "levies": levies,
        "rounding": rounding,
        "scale": rounding["scale"],
        "step": rounding["step"],
        "mode": rounding["mode"],
        "payable": payable,
    }


def read_rounding(data, currency, level=True):
    """A rounding with its defaults filled in; `payable` has no level."""
    obj(data, ("level", "scale", "increment", "mode") if level else ("scale", "increment", "mode"))
    kind = None
    if level:
        if "level" not in data:
            raise wrong()
        kind = text(data["level"])
        if kind not in ("line", "rate", "document"):
            raise bad()
    scale = whole(data["scale"], 0, MAX_SCALE) if "scale" in data else EXPONENT[currency]
    increment = whole(data["increment"], 1, MAX_SAFE) if "increment" in data else 1
    mode = text(data["mode"]) if "mode" in data else "halfExpand"
    if mode not in MODES:
        raise bad()
    return {"level": kind, "scale": scale, "step": Fraction(increment, 10**scale), "mode": mode}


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


def money(value, rule, scale=None):
    scale = rule["scale"] if scale is None else scale
    units = value * 10**scale
    assert units.denominator == 1
    units = units.numerator
    digits = str(abs(units)).rjust(scale + 1, "0")
    if scale:
        digits = f"{digits[:-scale]}.{digits[-scale:]}"
    return {"amount": ("-" if units < 0 else "") + digits, "currency": rule["currency"]}


def ratio_text(value):
    return f"{value.numerator}/{value.denominator}"


ZERO = Fraction(0)


def total_of(values):
    return sum(values, ZERO)


def assess_exclusive(lines, rule):
    """Per line: its net, net residual, cells by levy id and gross."""
    cells = [{} for _ in lines]

    def figure(index, one):
        amounts = lines[index]["amounts"]
        base = total_of(
            amounts[n] if n in amounts else cells[index][n][2] if n in cells[index] else ZERO for n in one["base"]
        )
        return base, base * one["factor"]

    def group(members, rounding):
        figures = [figure(index, one) for index, one in members]
        exacts = [exact for _, exact in figures]
        total = round_steps(total_of(exacts), rounding["step"], rounding["mode"])
        values = spread(exacts, total, rounding["step"])
        for (index, one), (base, exact), value in zip(members, figures, values):
            cells[index][one["id"]] = (base, exact, value)

    together = [one for one in rule["levies"] if one["rounding"]["level"] == "document"]
    for one in rule["levies"]:
        naming = [index for index, line in enumerate(lines) if one["id"] in line["named"]]
        level = one["rounding"]["level"]
        if level == "line":
            for index in naming:
                group([(index, one)], one["rounding"])
        elif level == "rate" and naming:
            group([(index, one) for index in naming], one["rounding"])
    members = [(index, one) for index, line in enumerate(lines) for one in together if one["id"] in line["named"]]
    if members:
        group(members, together[0]["rounding"])
    results = []
    for line, own in zip(lines, cells):
        net = total_of(line["amounts"].values())
        results.append((net, ZERO, own, net + total_of(value for _, _, value in own.values())))
    return results


def multiples(line, rule):
    """Each levy of the line as a multiple of the net, and the gross as one."""
    price = rule["amounts"][0]
    multiple = {}
    for one in rule["levies"]:
        if one["id"] in line["named"]:
            on = total_of(Fraction(1) if n == price else multiple.get(n, ZERO) for n in one["base"])
            multiple[one["id"]] = on * one["factor"]
    divisor = 1 + total_of(multiple.values())
    if divisor <= 0:
        raise bad()
    return multiple, divisor


def assess_inclusive(lines, rule):
    rounding = rule["rounding"]
    figured = [multiples(line, rule) for line in lines]  # every divisor before any rounding
    groups = {}
    for index, line in enumerate(lines):
        key = frozenset(line["named"])
        groups.setdefault((key, index if rounding["level"] == "line" else None), []).append(index)
    results = [None] * len(lines)
    price = rule["amounts"][0]
    for (key, _), indices in groups.items():
        grosses = [lines[index]["amounts"][price] for index in indices]
        if not key:
            for index, gross in zip(indices, grosses):
                results[index] = (gross, ZERO, {}, gross)
            continue
        multiple, divisor = figured[indices[0]]
        nets = [gross / divisor for gross in grosses]
        rounded_net = round_steps(total_of(nets), rule["step"], rounding["mode"])
        exacts = [net * factor for net in nets for factor in multiple.values()]
        values = spread(exacts, total_of(grosses) - rounded_net, rule["step"])
        width = len(multiple)
        for position, (index, gross, exact_net) in enumerate(zip(indices, grosses, nets)):
            own = slice(position * width, (position + 1) * width)
            rounded = dict(zip(multiple, values[own]))
            net = gross - total_of(rounded.values())
            cells = {}
            for one, exact in zip((one for one in rule["levies"] if one["id"] in key), exacts[own]):
                base = total_of(net if n == price else rounded.get(n, ZERO) for n in one["base"])
                cells[one["id"]] = (base, exact, rounded[one["id"]])
            results[index] = (net, exact_net - net, cells, gross)
        assert total_of(results[index][0] for index in indices) == rounded_net
    return results


def assess(rule_data, document):
    rule = read_rule(rule_data)
    lines = read_document(document, rule)
    results = (assess_exclusive if rule["prices"] == "exclusive" else assess_inclusive)(lines, rule)
    result_lines, sums = [], {}
    net_total = gross_total = ZERO
    for line, (net, net_residual, cells, gross) in zip(lines, results):
        net_total += net
        gross_total += gross
        written = []
        for one in rule["levies"]:
            if one["id"] not in cells:
                continue
            base, exact, value = cells[one["id"]]
            total = sums.setdefault(one["id"], [ZERO, ZERO, ZERO])
            total[0] += base
            total[1] += exact
            total[2] += value
            written.append(
                {
                    "id": one["id"],
                    "base": money(base, rule),
                    "rate": one["rate"],
                    "exact": ratio_text(exact),
                    "amount": money(value, rule),
                    "residual": ratio_text(exact - value),
                }
            )
        assert net + total_of(value for _, _, value in cells.values()) == gross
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
            "id": one["id"],
            "rate": one["rate"],
            "base": money(sums[one["id"]][0], rule),
            "exact": ratio_text(sums[one["id"]][1]),
            "amount": money(sums[one["id"]][2], rule),
            "residual": ratio_text(sums[one["id"]][1] - sums[one["id"]][2]),
        }
        for one in rule["levies"]
        if one["id"] in sums
    ]
    assert net_total + total_of(value[2] for value in sums.values()) == gross_total
    payable, scale = gross_total, rule["scale"]
    if rule["payable"] is not None:
        payable = round_steps(gross_total, rule["payable"]["step"], rule["payable"]["mode"])
        scale = max(scale, rule["payable"]["scale"])
    result = {} if rule["id"] is None else {"rule": rule["id"]}
    result.update(
        lines=result_lines,
        totals=totals,
        net=money(net_total, rule),
        gross=money(gross_total, rule),
        adjustment=money(payable - gross_total, rule, scale),
        payable=money(payable, rule, scale),
    )
    return result


def attempt(function, *arguments):
    try:
        return function(*arguments)
    except Refused as refused:
        return {"error": refused.kind}


# --- the rows -----------------------------------------------------------------------------------


def levy(identifier, percent, base=None, **rounding):
    out = {"id": identifier, "rate": {"percent": percent}}
    if base is not None:
        out["base"] = base
    if rounding:
        out["rounding"] = rounding
    return out


def rule(levies, prices="exclusive", currency="EUR", amounts=None, identifier=None, payable=None, **rounding):
    out = {} if identifier is None else {"id": identifier}
    out.update(currency=currency, prices=prices)
    if amounts is not None:
        out["amounts"] = amounts
    out.update(levies=levies, rounding={"level": "line", **rounding})
    if payable is not None:
        out["payable"] = payable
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
    return rows + level_rows()


def lines_of(prices_by_line, levies=("vat",)):
    return doc(*(line(str(index), list(levies), price=price) for index, price in enumerate(prices_by_line, 1)))


def level_rows():
    """Rounding per rate and per document, a levy's own rounding, groups and cash."""
    vat = [levy("vat", "19")]
    three = lines_of(("1.07", "1.07", "1.07"))
    two = [levy("a", "10", ["price"]), levy("b", "10", ["price"])]
    rows = []
    for level in ("line", "rate", "document"):
        rows += [
            (f"three equal lines, {level}", rule(vat, level=level), three),
            (f"a credit of three equal lines, {level}", rule(vat, level=level), lines_of(("-1.07",) * 3)),
            (f"two levies at one percent, {level}", rule(two, level=level), lines_of(("1.07",) * 3, ("b", "a"))),
            (
                f"mixed signs and zero lines, {level}",
                rule(vat, level=level),
                lines_of(("0", "1.07", "-1.07", "0.03", "0", "-0.08", "1.07")),
            ),
            (
                f"unnecessary, cells sharing an exact sum, {level}",
                rule([levy("half", "50")], level=level, mode="unnecessary"),
                lines_of(("0.01", "0.01"), ("half",)),
            ),
            (
                f"unnecessary, a sum off the step, {level}",
                rule([levy("half", "50")], level=level, mode="unnecessary"),
                lines_of(("-0.01",), ("half",)),
            ),
            (
                f"inclusive groups, {level}",
                rule(two, "inclusive", level=level),
                doc(
                    line("1", ["a", "b"], price="1.00"),
                    line("2", ["a"], price="1.00"),
                    line("3", ["b", "a"], price="1.00"),
                    line("4", [], price="0.07"),
                    line("5", ["a", "b"], price="-0.03"),
                    line("6", ["a", "b"], price="0"),
                ),
            ),
            (
                f"inclusive, one levy's total more than a step from exact, {level}",
                rule([levy("a", "10.1", ["price"]), levy("b", "10", ["price"])], "inclusive", level=level),
                lines_of(("0.07",) * 4, ("a", "b")),
            ),
            (
                f"inclusive under unnecessary, cells rounded anyway, {level}",
                rule(two, "inclusive", level=level, mode="unnecessary"),
                lines_of(("0.06",), ("a", "b")),
            ),
        ]
    for mode in MODES[:5]:
        rows += [
            (f"a tie at rate, {mode}", rule([levy("v", "25")], level="rate", mode=mode), lines_of(("0.06", "0.04"), ("v",))),
            (
                f"an inclusive group, {mode}",
                rule([levy("v", "25")], "inclusive", level="rate", mode=mode),
                lines_of(("0.02", "0.03", "0.02"), ("v",)),
            ),
        ]
    duty = [levy("duty", "4", level="line", scale=0), levy("vat", "20", ["price", "duty"], level="rate")]
    mixed = [
        levy("first", "7", level="document"),
        levy("own", "3.5", level="line"),
        levy("second", "0.7", ["price", "own"], level="document"),
        levy("last", "1.1", ["price", "own"], level="rate"),
    ]
    rows += [
        ("duty per line to whole euros, VAT per rate", rule(duty), lines_of(("99.99", "10", "12.50"), ("duty", "vat"))),
        ("levels mixed, document levies last", rule(mixed), lines_of(("1.07", "2.13", "-0.55"), ("second", "own", "first", "last"))),
        (
            "a levy's rounding replaces the rule's, not field by field",
            rule([levy("own", "19", level="line"), levy("rules", "19")], scale=4, mode="trunc"),
            lines_of(("1.07",), ("own", "rules")),
        ),
        (
            "the rule's level is not a levy's own",
            rule([levy("a", "19", level="line")], level="document"),
            three | {"lines": [dict(one, levies=["a"]) for one in three["lines"]]},
        ),
        (
            "document with identical rounding written two ways",
            rule([levy("a", "7", level="document", scale=2, increment=10), levy("b", "7", level="document", scale=1)]),
            lines_of(("1.07", "1.07"), ("a", "b")),
        ),
    ]
    chf = {"currency": "CHF"}
    for description, price in (("", "9.95"), (", a credit", "-9.95")):
        rows.append(
            (
                f"cash rounding{description}",
                rule([levy("vat", "8.1")], currency="CHF", payable={"increment": 5}),
                doc(line("1", ["vat"], price=price, **chf)),
            )
        )
    for mode in MODES:
        for sign in ("", "-"):
            rows.append(
                (
                    f"payable {mode}, a tie {sign}",
                    rule([], payable={"increment": 10, "mode": mode}),
                    lines_of((f"{sign}0.25",), ()),
                )
            )
    rows += [
        ("payable of nothing but defaults", rule(vat, payable={}), three),
        ("payable finer than the rule", rule([levy("v", "19")], scale=0, payable={}), lines_of(("7",), ("v",))),
        ("payable coarser than the rule", rule(vat, scale=4, payable={"increment": 5}), lines_of(("1.07",))),
        ("payable scale above the rule's", rule(vat, payable={"scale": 4, "increment": 25}), lines_of(("1.07",))),
        ("payable of no lines", rule(vat, payable={"increment": 5}), doc()),
        ("payable step no multiple of the rule's", rule(vat, increment=2, payable={"increment": 5}), lines_of(("1.06",))),
    ]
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
    level = generator.choice(("line", "rate", "document"))
    drawn = []
    for index in range(generator.randint(1, 5)):
        base = None
        if generator.random() < 0.7:
            base = generator.sample(names, generator.randint(1, len(names)))
            if prices == "inclusive" and "price" not in base:
                base.append("price")
        identifier = f"l{index}"
        if base is not None:
            base = [name for name in base if name in names] or [amounts[0]]
        levies.append(levy(identifier, generator.choice(PERCENTS), base))
        drawn.append(identifier)
        # a levy at level document has no amount a later base could name
        names.append(identifier)
    rounding = {"level": level}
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
    if prices == "exclusive":
        own_rounding(generator, levies, level, scale, increment, rounding.get("mode"))
    together = {one["id"] for one in levies if one.get("rounding", {"level": level})["level"] == "document"}
    for one in levies:
        if "base" in one:
            one["base"] = [name for name in one["base"] if name not in together] or [amounts[0]]
    payable = None
    if generator.random() < 0.3:
        payable = {"increment": generator.choice((1, 5, 25, 100))}
        if generator.random() < 0.3:
            payable["scale"] = generator.choice((0, 2, 4))
        if generator.random() < 0.5:
            payable["mode"] = generator.choice(MODES[:5])
    size = generator.choice((10, 1000, 10**6, 10**20))
    lines = []
    for index in range(generator.randint(1, 6)):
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
        rule(levies, prices, currency, None if amounts == ["price"] else amounts, payable=payable, **rounding),
        doc(*lines),
    )


def own_rounding(generator, levies, level, scale, increment, mode):
    """Gives some levies their own rounding; those that end up at level document get identical ones."""
    shared = None
    for one in levies:
        if generator.random() < 0.6:
            continue
        units = increment * generator.choice((1, 1, 2, 5, 10, 100))
        own = {"level": generator.choice(("line", "rate", "document"))}
        places = scale
        if places and units % 10 == 0 and generator.random() < 0.5:
            units, places = units // 10, places - 1
        own.update(scale=places, increment=units)
        chosen = generator.choice(MODES[:5])
        if generator.random() < 0.5:
            own["mode"] = chosen
        if own["level"] == "document":
            if level == "document":
                # beside the levies that take the rule's, only the rule's own will do
                own = {"level": "document", "scale": scale, "increment": increment}
                if mode is not None:
                    own["mode"] = mode
            elif shared is None:
                shared = own
            own = shared if level != "document" else own
        one["rounding"] = dict(own)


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

        ("no currency", without("currency")),
        ("currency null", change(currency=None)),
        ("an unknown currency", change(currency="XXZ")),
        ("no prices", without("prices")),
        ("unknown prices", change(prices="gross")),
        ("an empty id", change(id="")),
        ("an id that is no string", change(id=1)),
        ("amounts empty", change(amounts=[])),
        ("amounts not a list", change(amounts="price", levies=[])),
        ("an empty amount name", change(amounts=["price", ""])),
        ("an amount twice", change(amounts=["price", "price"])),
        ("an amount that is no string", change(amounts=[1], levies=[])),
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
        ("level rate", change(rounding={"level": "rate"})),
        ("level document, a base naming a levy", change(rounding={"level": "document"})),
        ("an unknown level", change(rounding={"level": "invoice"})),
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
    ]
    one = levy("a", "1")

    def with_own(own, **others):
        return {**levies({**one, "rounding": own}), **others}

    line_level = {"level": "line"}
    document = {"level": "document"}
    rows += [
        ("a levy's own rounding", with_own({"level": "rate", "scale": 0, "increment": 5, "mode": "trunc"})),
        ("a levy's own rounding, inclusive", with_own(line_level, prices="inclusive")),
        ("a levy's rounding null", with_own(None)),
        ("a levy's rounding that is no object", with_own("line")),
        ("a levy's rounding without a level", with_own({"scale": 2})),
        ("a levy's rounding of an unknown level", with_own({"level": "invoice"})),
        ("a levy's rounding with an unknown field", with_own({"level": "line", "payable": 1})),
        ("a levy's rounding with a mode that doesn't mirror", with_own({"level": "line", "mode": "ceil"})),
        ("a levy's rounding with a bad scale", with_own({"level": "line", "scale": -1})),
        ("a levy's step finer than the rule's", with_own({"level": "line", "scale": 3})),
        ("a levy's default scale finer than the rule's", with_own(line_level, rounding={"level": "line", "scale": 0})),
        ("a levy's default increment off the rule's", with_own(line_level, rounding={"level": "line", "increment": 5})),
        ("a levy's step no multiple of the rule's", with_own({"level": "line", "increment": 5}, rounding={"level": "line", "increment": 2})),
        ("a levy's step the rule's at another scale", with_own({"level": "line", "scale": 4, "increment": 500}, rounding={"level": "line", "increment": 5})),
        ("a levy's step a multiple of the rule's", with_own({"level": "line", "scale": 0}, rounding={"level": "line", "increment": 25})),
        ("document levies, one rounding", change(levies=[levy("a", "1", **document), levy("b", "1", **document)])),
        ("document, defaults written and left out", change(levies=[levy("a", "1", level="document", scale=2), levy("b", "1", **document)])),
        ("document, one step written two ways", change(levies=[levy("a", "1", level="document", increment=10), levy("b", "1", level="document", scale=1)])),
        ("document, two modes", change(levies=[levy("a", "1", level="document", mode="trunc"), levy("b", "1", **document)])),
        ("document, two steps", change(levies=[levy("a", "1", level="document", increment=5), levy("b", "1", **document)])),
        ("document, the rule's and a levy's own differing", change(levies=[levy("a", "1"), levy("b", "1", level="document", mode="trunc")], rounding=document)),
        ("document named in a later base", change(levies=[levy("a", "1", **document), levy("b", "1", ["a"])])),
        ("document named in a later base, both at document", change(levies=[levy("a", "1"), levy("b", "1", ["a"])], rounding=document)),
        ("document named in a later base, inclusive", change(prices="inclusive", levies=[levy("a", "1"), levy("b", "1", ["price", "a"])], rounding=document)),
        ("document naming an earlier line levy", change(levies=[levy("a", "1"), levy("b", "1", ["a"], **document)])),
        ("payable", change(payable={"scale": 0, "increment": 5, "mode": "unnecessary"})),
        ("payable empty", change(payable={})),
        ("payable null", change(payable=None)),
        ("payable not an object", change(payable=5)),
        ("payable has no level", change(payable={"level": "line"})),
        ("payable with an unknown field", change(payable={"currency": "EUR"})),
        ("payable with a bad scale", change(payable={"scale": 1001})),
        ("payable with a scale as a string", change(payable={"scale": "2"})),
        ("payable with an increment of zero", change(payable={"increment": 0})),
        ("payable with an unknown mode", change(payable={"mode": "up"})),
        ("payable with a mode that doesn't mirror", change(payable={"mode": "floor"})),
        ("payable's step no multiple of the rule's", change(rounding={"level": "line", "increment": 2}, payable={"increment": 5})),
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
    cases = assess_rows() + [random_row(generator, number) for number in range(250)]
    assessed = [
        {"description": description, "rule": data, "document": document, "result": attempt(assess, data, document)}
        for description, data, document in cases
    ]
    texts = {}
    for name, description, operation, rows in (
        ("rule", "What levyRule accepts and refuses.", "levies.levyRule", rules),
        ("assess", "Percent levies on documents, at every level of rounding.", "levies.assess", assessed),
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
