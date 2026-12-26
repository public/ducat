#!/usr/bin/env python3
"""Reference vectors for ducat's levies, computed with Python's standard library from
docs/explanation/tax-design.md ("The rule", "The document", "The result", "Calculation and rounding
points", "The spread", "Tax-inclusive prices", "Conditions, bounds and rates per unit"), independently of ducat's TypeScript:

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
- a levy's conditions sum amounts as given and earlier levies as rounded over the line, the
  consignment or the document, converted exactly into the threshold's currency, and compare the
  magnitude; a min and max then clamp the magnitude of the exact amount, per line or over a group
  shared pro rata;
- an amount in another currency is converted at the document's rate for that direction and rounded
  to the rule's step, a bound to the levy's step; conversions lists every rate used;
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
GENERATOR_VERSION = "4"
EXPONENT = {"CHF": 2, "EUR": 2, "GBP": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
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


def amount_value(source):
    """A condition's or bound's amount: a decimal, zero or more, and the decimals it is written at."""
    match = DECIMAL.fullmatch(text(source))
    value = decimal(source)
    if value < 0:
        raise bad()
    fraction, exponent = match.group(3) or "", int(match.group(4) or "0")
    return value, len(fraction) - exponent


def currency_of(value):
    if text(value) not in EXPONENT:
        raise bad()
    return value


def one_of(value, choices):
    if text(value) not in choices:
        raise bad()
    return value


def read_condition(data, names):
    obj(data, ("on", "of", "is", "amount"))
    if any(key not in data for key in ("on", "of", "is", "amount")):
        raise wrong()
    on = one_of(data["on"], ("line", "consignment", "document"))
    of = [name_of(name) for name in array(data["of"])]
    if not of or len(set(of)) != len(of) or any(name not in names for name in of):
        raise bad()
    test = one_of(data["is"], ("atLeast", "over", "upTo", "below"))
    amount = obj(data["amount"], ("amount", "currency"))
    if "amount" not in amount or "currency" not in amount:
        raise wrong()
    return {"on": on, "of": of, "is": test, "amount": amount_value(amount["amount"])[0], "currency": currency_of(amount["currency"])}


def read_bound(data, currency):
    obj(data, ("amount", "currency", "per"))
    if "amount" not in data or "per" not in data:
        raise wrong()
    per = one_of(data["per"], ("line", "consignment", "document"))
    value, scale = amount_value(data["amount"])
    own = currency_of(data["currency"]) if "currency" in data else currency
    return {"value": value, "scale": max(scale, EXPONENT[own]), "currency": own, "per": per}


KINDS = ("percent", "perUnit", "sum", "greatest", "least")
DEPTH = 10


def read_rate(data, currency, depth=1):
    """A rate as a tree: (kind, what it holds). The levy's own rate is at depth 1."""
    obj(data, KINDS)
    if len(data) > 1:
        raise wrong()
    if not data or depth > DEPTH:
        raise bad()
    ((kind, held),) = data.items()
    if kind == "percent":
        return kind, percent_value(held) / 100
    if kind == "perUnit":
        obj(held, ("amount", "unit", "currency"))
        if "amount" not in held or "unit" not in held:
            raise wrong()
        amount = decimal(text(held["amount"]))
        unit = name_of(held["unit"])
        own = currency_of(held["currency"]) if "currency" in held else currency
        return kind, (amount, unit, own)
    if not array(held):
        raise bad()
    return kind, [read_rate(one, currency, depth + 1) for one in held]


def leaves(rate):
    """The percent and perUnit rates of a tree, in the order written."""
    kind, held = rate
    if kind in ("percent", "perUnit"):
        yield rate
    else:
        for one in held:
            yield from leaves(one)


def kinds_of(rate):
    yield rate[0]
    if rate[0] not in ("percent", "perUnit"):
        for one in rate[1]:
            yield from kinds_of(one)


def units_of(rate):
    """Each unit the rate names, once, in the order of the rate."""
    return list(dict.fromkeys(held[1] for kind, held in leaves(rate) if kind == "perUnit"))


def currencies_of(rate, currency):
    """The other currencies of a rate's specific parts, sorted."""
    return sorted({held[2] for kind, held in leaves(rate) if kind == "perUnit"} - {currency})


def specific(held, quantities, rates, currency):
    """A perUnit rate on a line: its amount, in the rule's currency, times the quantity."""
    amount, unit, own = held
    if own != currency:
        amount *= rate_of(rates, own, currency)
    return amount * quantities[unit]


def evaluate_rate(rate, base, quantities, rates, currency, picks):
    """The exact value of a rate tree on one line; picks gets an entry per greatest and least."""
    kind, held = rate
    if kind == "percent":
        return base * held
    if kind == "perUnit":
        return specific(held, quantities, rates, currency)
    place = len(picks)
    if kind != "sum":
        picks.append(None)
    values = [evaluate_rate(one, base, quantities, rates, currency, picks) for one in held]
    if kind == "sum":
        return total_of(values)
    if any(value > 0 for value in values) and any(value < 0 for value in values):
        raise bad()
    wanted = (max if kind == "greatest" else min)(abs(value) for value in values)
    chosen = next(i for i, value in enumerate(values) if abs(value) == wanted)
    picks[place] = chosen
    return values[chosen]


def shortest(value):
    """A terminating decimal as its shortest string."""
    scale = 0
    while (value * 10**scale).denominator != 1:
        scale += 1
    return money_in(value, "", scale)["amount"]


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
        obj(entry, ("id", "rate", "base", "when", "min", "max", "rounding"))
        identifier = name_of(entry.get("id"))
        if identifier in names:
            raise bad()
        if "rate" not in entry:
            raise bad()
        rate = read_rate(entry["rate"], currency)
        if prices == "inclusive" and {"greatest", "least"} & set(kinds_of(rate)):
            raise bad()
        base = amounts
        if "base" in entry:
            base = [name_of(name) for name in array(entry["base"])]
            if not base or len(set(base)) != len(base) or any(name not in names for name in base):
                raise bad()
        if prices == "inclusive" and amounts[0] not in base:
            raise bad()
        when = []
        if "when" in entry:
            when = [read_condition(one, names) for one in array(entry["when"])]
        bounds = {name: read_bound(entry[name], currency) for name in ("min", "max") if name in entry}
        if len({one["per"] for one in bounds.values()}) > 1:
            raise bad()
        if len(bounds) == 2 and bounds["min"]["currency"] == bounds["max"]["currency"]:
            if bounds["min"]["value"] > bounds["max"]["value"]:
                raise bad()
        if prices == "inclusive" and (when or bounds):
            raise bad()
        names.append(identifier)
        levies.append(
            {
                "id": identifier,
                "rate": entry["rate"],
                "tree": rate,
                "base": base,
                "when": when,
                "bounds": bounds,
            }
        )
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
    for one in levies:
        for bound in one["bounds"].values():
            if bound["currency"] == currency and (bound["value"] / one["rounding"]["step"]).denominator != 1:
                raise bad()
            if bound["per"] != "line" and one["rounding"]["level"] != "rate":
                raise bad()
    together = [one for one in levies if one["rounding"]["level"] == "document"]
    if together:
        first = together[0]["rounding"]
        if any((one["rounding"]["step"], one["rounding"]["mode"]) != (first["step"], first["mode"]) for one in together):
            raise bad()
        late = {one["id"] for one in together}
        if any(late.intersection(one["base"]) or any(late.intersection(c["of"]) for c in one["when"]) for one in levies):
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
    scale = len(amount.partition(".")[2])
    return Fraction(amount), currency, max(scale, EXPONENT[currency])


def read_rates(data):
    """A vector writes each Rate as {from, to, rate}; anything else is not a Rate."""
    rates = {}
    for entry in array(data):
        if not isinstance(entry, dict) or set(entry) != {"from", "to", "rate"}:
            raise wrong()
        pair = (entry["from"], entry["to"])
        if pair[0] == pair[1] or pair in rates:
            raise bad()
        rates[pair] = percent_value(entry["rate"])
        assert rates[pair] > 0 and all(code in EXPONENT for code in pair)
    return rates


def rate_of(rates, source, target):
    if (source, target) not in rates:
        raise bad()
    return rates[(source, target)]


def read_document(data, rule):
    obj(data, ("lines", "rates"))
    rates = read_rates(data["rates"]) if "rates" in data else {}
    ids = [levy["id"] for levy in rule["levies"]]
    lines, seen = [], set()
    for entry in array(data.get("lines")):
        obj(entry, ("id", "amounts", "levies", "consignment", "quantity"))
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
        written = {name: read_amount(given[name]) for name in rule["amounts"]}
        for value, currency, _ in written.values():
            if currency == rule["currency"] and (value / rule["step"]).denominator != 1:
                raise bad()
        if "levies" not in entry:
            raise bad()
        named = [text(name) for name in array(entry["levies"])]
        if len(set(named)) != len(named) or any(name not in ids for name in named):
            raise bad()
        consignment = name_of(entry["consignment"]) if "consignment" in entry else None
        for one in rule["levies"]:
            per = [c["on"] for c in one["when"]] + [b["per"] for b in one["bounds"].values()]
            if consignment is None and one["id"] in named and "consignment" in per:
                raise bad()
        quantities = {}
        if "quantity" in entry:
            if not isinstance(entry["quantity"], dict):
                raise wrong()
            for unit, value in entry["quantity"].items():
                if unit == "":
                    raise bad()
                quantities[unit] = decimal(text(value))
        for one in rule["levies"]:
            if one["id"] in named and any(unit not in quantities for unit in units_of(one["tree"])):
                raise bad()
        lines.append(
            {"id": identifier, "given": written, "named": set(named), "consignment": consignment,
             "quantities": quantities}
        )
    return lines, rates


def convert_amounts(lines, rates, rule):
    """Step 1: each line's amounts in the rule's currency, and what was converted."""
    converted = []
    for one in lines:
        one["amounts"] = {}
        for name in rule["amounts"]:
            value, currency, scale = one["given"][name]
            if currency != rule["currency"]:
                exact = value * rate_of(rates, currency, rule["currency"])
                rounded = round_steps(exact, rule["step"], rule["mode"])
                converted.append(
                    {
                        "what": "amount",
                        "line": one["id"],
                        "name": name,
                        "from": money_in(value, currency, scale),
                        "rate": {"from": currency, "to": rule["currency"]},
                        "amount": money(rounded, rule),
                        "residual": ratio_text(exact - rounded),
                    }
                )
                value = rounded
            one["amounts"][name] = value
        total = total_of(one["amounts"].values())
        for levy_read in rule["levies"]:
            if levy_read["id"] in one["named"]:
                if any(one["quantities"][unit] * total < 0 for unit in units_of(levy_read["tree"])):
                    raise bad()
    return converted


def specific_rates(one, rates, rule):
    """The conversions of a levy's foreign perUnit rates, each of which needs its rate."""
    for source in currencies_of(one["tree"], rule["currency"]):
        rate_of(rates, source, rule["currency"])
    return [
        {"what": "perUnit", "levy": one["id"], "rate": {"from": source, "to": rule["currency"]}}
        for source in currencies_of(one["tree"], rule["currency"])
    ]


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


def money_in(value, currency, scale):
    units = value * 10**scale
    assert units.denominator == 1
    units = units.numerator
    digits = str(abs(units)).rjust(scale + 1, "0")
    if scale:
        digits = f"{digits[:-scale]}.{digits[-scale:]}"
    return {"amount": ("-" if units < 0 else "") + digits, "currency": currency}


def money(value, rule, scale=None):
    return money_in(value, rule["currency"], rule["scale"] if scale is None else scale)


def ratio_text(value):
    return f"{value.numerator}/{value.denominator}"


ZERO = Fraction(0)


def total_of(values):
    return sum(values, ZERO)


TESTS = {
    "atLeast": lambda value, at: value >= at,
    "over": lambda value, at: value > at,
    "upTo": lambda value, at: value <= at,
    "below": lambda value, at: value < at,
}


def in_scope(lines, index, on):
    if on == "line":
        return [index]
    if on == "document":
        return list(range(len(lines)))
    return [i for i, line in enumerate(lines) if line["consignment"] == lines[index]["consignment"]]


def clamp(magnitude, bounds):
    """The magnitude within the bounds, and the bound that changed it."""
    if "min" in bounds and magnitude < bounds["min"]:
        return bounds["min"], "min"
    if "max" in bounds and magnitude > bounds["max"]:
        return bounds["max"], "max"
    return magnitude, None


def assess_exclusive(lines, rule, rates):
    """Per line: its net, net residual, cells by levy id and gross. And the levies' conversions."""
    cells = [{} for _ in lines]
    used = {}

    def evaluate(index, one, thresholds):
        """The conditions of a cell: whether each holds, and what it compared."""
        decided = []
        for condition in one["when"]:
            target, total = condition["currency"], ZERO

            def into(value, source):
                if source == target:
                    return value
                thresholds.add((source, target))
                return value * rate_of(rates, source, target)

            for name in condition["of"]:
                if name not in rule["amounts"] and rule["currency"] != target:
                    into(ZERO, rule["currency"])  # needed whether or not a line names the levy
                for other in in_scope(lines, index, condition["on"]):
                    if name in rule["amounts"]:
                        value, currency, _ = lines[other]["given"][name]
                        total += into(value, currency)
                    elif name in cells[other]:
                        total += into(cells[other][name]["value"], rule["currency"])
            met = TESTS[condition["is"]](abs(total), condition["amount"])
            decided.append((met, total, target))
        return decided

    def convert_bounds(one):
        """The levy's bounds in the rule's currency, and the entries of the converted ones."""
        bounds, entries = {}, {}
        step, mode = one["rounding"]["step"], one["rounding"]["mode"]
        for name, bound in one["bounds"].items():
            value = bound["value"]
            if bound["currency"] != rule["currency"]:
                exact = value * rate_of(rates, bound["currency"], rule["currency"])
                value = round_steps(exact, step, mode)
                entries[name] = {
                    "what": "bound",
                    "levy": one["id"],
                    "bound": name,
                    "from": money_in(bound["value"], bound["currency"], bound["scale"]),
                    "rate": {"from": bound["currency"], "to": rule["currency"]},
                    "amount": money(value, rule),
                    "residual": ratio_text(exact - value),
                }
            bounds[name] = value
        if len(bounds) == 2 and bounds["min"] > bounds["max"]:
            raise bad()
        return bounds, entries

    def figures_of(one):
        """The levy's cells before rounding, by line."""
        naming = [index for index, line in enumerate(lines) if one["id"] in line["named"]]
        if not naming:
            return []
        thresholds = set()
        per_unit = specific_rates(one, rates, rule)
        bounds, entries = convert_bounds(one)
        figures = []
        for index in naming:
            amounts = lines[index]["amounts"]
            base = total_of(
                amounts[n] if n in amounts else cells[index][n]["value"] if n in cells[index] else ZERO
                for n in one["base"]
            )
            when = evaluate(index, one, thresholds)
            met = all(holds for holds, _, _ in when)
            exact, picks, quantities = ZERO, [], {}
            if met:
                own = lines[index]["quantities"]
                exact = evaluate_rate(one["tree"], base, own, rates, rule["currency"], picks)
                quantities = {unit: shortest(own[unit]) for unit in units_of(one["tree"])}
            figures.append(
                {"index": index, "id": one["id"], "base": base, "exact": exact, "picks": picks,
                 "quantities": quantities, "value": ZERO, "met": met, "when": when, "bound": None}
            )
        compared = any(figure["met"] and figure["exact"] != 0 for figure in figures)
        if one["bounds"] and compared:
            per = next(iter(one["bounds"].values()))["per"]
            for members in partitions(one, figures):
                total = total_of(figure["exact"] for figure in members)
                signs = {figure["exact"] > 0 for figure in members if figure["exact"] != 0}
                if len(signs) > 1:
                    assert per != "line"
                    raise bad()
                if total == 0:
                    continue
                magnitude, hit = clamp(abs(total), bounds)
                if hit is None:
                    continue
                for figure in members:
                    if figure["exact"] != 0:
                        figure["exact"] = figure["exact"] * magnitude / abs(total)
                        figure["bound"] = hit
        used[one["id"]] = [
            {"what": "threshold", "levy": one["id"], "rate": {"from": source, "to": target}}
            for source, target in sorted(thresholds)
        ] + per_unit + [entries[name] for name in ("min", "max") if compared and name in entries]
        return figures

    def partitions(one, figures):
        """What a bound covers: each cell, or the met cells of a consignment or of the document."""
        per = next(iter(one["bounds"].values()))["per"] if one["bounds"] else None
        met = [figure for figure in figures if figure["met"]]
        if per == "line":
            return [[figure] for figure in met]
        if per == "consignment":
            groups = {}
            for figure in met:
                groups.setdefault(lines[figure["index"]]["consignment"], []).append(figure)
            return list(groups.values())
        return [met]

    def round_group(members, rounding):
        exacts = [figure["exact"] for figure in members]
        total = round_steps(total_of(exacts), rounding["step"], rounding["mode"])
        for figure, value in zip(members, spread(exacts, total, rounding["step"])):
            figure["value"] = value

    def keep(figures):
        for figure in figures:
            cells[figure["index"]][figure["id"]] = figure

    together = [one for one in rule["levies"] if one["rounding"]["level"] == "document"]
    for one in rule["levies"]:
        level = one["rounding"]["level"]
        if level == "document":
            continue
        figures = figures_of(one)
        grouped = any(bound["per"] != "line" for bound in one["bounds"].values())
        if level == "line":
            for figure in figures:
                round_group([figure], one["rounding"])
        elif grouped:
            for members in partitions(one, figures):
                round_group(members, one["rounding"])
        elif figures:
            round_group(figures, one["rounding"])
        keep(figures)
    last = {one["id"]: figures_of(one) for one in together}
    members = [figure for index in range(len(lines)) for one in together for figure in last[one["id"]] if figure["index"] == index]
    if members:
        round_group(members, together[0]["rounding"])
    keep(members)
    results = []
    for line, own in zip(lines, cells):
        net = total_of(line["amounts"].values())
        results.append((net, ZERO, own, net + total_of(figure["value"] for figure in own.values())))
    return results, [entry for one in rule["levies"] for entry in used.get(one["id"], [])]


def multiples(line, rule, rates):
    """Each levy of the line as a multiple of the net plus a specific part."""
    price = rule["amounts"][0]
    multiple, fixed = {}, {}
    for one in rule["levies"]:
        if one["id"] in line["named"]:
            parts = list(leaves(one["tree"]))
            percent = total_of(held for kind, held in parts if kind == "percent")
            own = total_of(
                specific(held, line["quantities"], rates, rule["currency"]) for kind, held in parts if kind == "perUnit"
            )
            multiple[one["id"]] = percent * total_of(Fraction(1) if n == price else multiple.get(n, ZERO) for n in one["base"])
            fixed[one["id"]] = percent * total_of(fixed.get(n, ZERO) for n in one["base"]) + own
    divisor = 1 + total_of(multiple.values())
    if divisor <= 0:
        raise bad()
    return multiple, fixed, divisor


def assess_inclusive(lines, rule, rates):
    rounding = rule["rounding"]
    # every rate needed and every divisor before any rounding
    used = [entry for one in rule["levies"] if any(one["id"] in line["named"] for line in lines)
            for entry in specific_rates(one, rates, rule)]
    figured = [multiples(line, rule, rates) for line in lines]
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
        nets, exacts = [], []
        for index, gross in zip(indices, grosses):
            multiple, fixed, divisor = figured[index]
            net = (gross - total_of(fixed.values())) / divisor
            nets.append(net)
            exacts += [factor * net + fixed[name] for name, factor in multiple.items()]
        rounded_net = round_steps(total_of(nets), rule["step"], rounding["mode"])
        values = spread(exacts, total_of(grosses) - rounded_net, rule["step"])
        names = list(figured[indices[0]][0])
        width = len(names)
        for position, (index, gross, exact_net) in enumerate(zip(indices, grosses, nets)):
            own = slice(position * width, (position + 1) * width)
            rounded = dict(zip(names, values[own]))
            net = gross - total_of(rounded.values())
            cells = {}
            for one, exact in zip((one for one in rule["levies"] if one["id"] in key), exacts[own]):
                base = total_of(net if n == price else rounded.get(n, ZERO) for n in one["base"])
                quantities = {unit: shortest(lines[index]["quantities"][unit]) for unit in units_of(one["tree"])}
                cells[one["id"]] = {"base": base, "exact": exact, "value": rounded[one["id"]], "met": True,
                                    "when": [], "picks": [], "quantities": quantities, "bound": None}
            results[index] = (net, exact_net - net, cells, gross)
        assert total_of(results[index][0] for index in indices) == rounded_net
    return results, used


def decided_of(figure):
    out = {}
    if figure["when"]:
        out["when"] = [
            {"met": met, "compared": {"amount": ratio_text(total), "currency": currency}}
            for met, total, currency in figure["when"]
        ]
    if figure["picks"]:
        out["picks"] = figure["picks"]
    if figure["bound"] is not None:
        out["bound"] = figure["bound"]
    return out


def assess(rule_data, document):
    rule = read_rule(rule_data)
    lines, rates = read_document(document, rule)
    conversions = convert_amounts(lines, rates, rule)
    if rule["prices"] == "exclusive":
        results, used = assess_exclusive(lines, rule, rates)
    else:
        results, used = assess_inclusive(lines, rule, rates)
    conversions += used
    result_lines, sums = [], {}
    net_total = gross_total = ZERO
    for line, (net, net_residual, cells, gross) in zip(lines, results):
        net_total += net
        gross_total += gross
        written = []
        for one in rule["levies"]:
            if one["id"] not in cells:
                continue
            figure = cells[one["id"]]
            base, exact, value = figure["base"], figure["exact"], figure["value"]
            total = sums.setdefault(one["id"], [ZERO, ZERO, ZERO])
            total[0] += base if figure["met"] else ZERO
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
                    **({"quantities": figure["quantities"]} if figure["quantities"] else {}),
                    "decided": decided_of(figure),
                }
            )
        assert net + total_of(figure["value"] for figure in cells.values()) == gross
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
        conversions=conversions,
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
        ("a quantity no levy uses", doc(dict(one, quantity={"kg": "1"}))),
        ("a consignment no levy asks for", doc(dict(one, consignment="c"))),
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
    rows += condition_rule_rows(good)
    rows += rate_rule_rows()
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


def cond(on, of, test, amount, currency="EUR"):
    return {"on": on, "of": of, "is": test, "amount": {"amount": amount, "currency": currency}}


def bound(amount, per="line", currency=None):
    return {"amount": amount, "per": per, **({} if currency is None else {"currency": currency})}


def condition_rule_rows(good):
    """What levyRule makes of when, min and max: each refusal with one fault."""

    def with_levy(prices="exclusive", level="line", currency="EUR", own=None, **fields):
        one = {**levy("b", "10"), **fields}
        if own is not None:
            one["rounding"] = own
        return rule([levy("a", "5"), one], prices, currency, level=level)

    def when(**changes):
        one = cond("line", ["price"], "over", "150")
        one.update(changes)
        return with_levy(when=[one])

    def missing(key):
        one = cond("line", ["price"], "over", "150")
        del one[key]
        return with_levy(when=[one])

    def money_of(value):
        return when(amount=value)

    rows = [
        ("a condition of every kind", with_levy(when=[cond(on, ["price", "a"], test, "1", "USD")
            for on, test in (("line", "atLeast"), ("consignment", "over"), ("document", "upTo"), ("line", "below"))])),
        ("when empty", with_levy(when=[])),
        ("when empty, inclusive", with_levy("inclusive", when=[])),
        ("when not a list", with_levy(when={})),
        ("when null", with_levy(when=None)),
        ("a condition that is no object", with_levy(when=["over"])),
        ("a condition with an unknown field", when(per="line")),
        *[(f"a condition without {key}", missing(key)) for key in ("on", "of", "is", "amount")],
        ("an unknown scope", when(on="parcel")),
        ("a scope that is no string", when(on=1)),
        ("of empty", when(of=[])),
        ("of not a list", when(of="price")),
        ("of naming nothing", when(of=["freight"])),
        ("of naming itself", when(of=["b"])),
        ("of naming a later levy", rule([levy("a", "1") | {"when": [cond("line", ["b"], "over", "1")]}, levy("b", "1")])),
        ("of naming a name twice", when(of=["price", "price"])),
        ("of naming an empty name", when(of=[""])),
        ("of holding a number", when(of=[1])),
        ("an unknown comparison", when(**{"is": "above"})),
        ("a comparison that is no string", when(**{"is": True})),
        ("a threshold that is a string", money_of("150")),
        ("a threshold without an amount", money_of({"currency": "EUR"})),
        ("a threshold without a currency", money_of({"amount": "150"})),
        ("a threshold with an unknown field", money_of({"amount": "150", "currency": "EUR", "unit": "kg"})),
        ("a threshold that is a number", money_of({"amount": 150, "currency": "EUR"})),
        ("a threshold below zero", money_of({"amount": "-1", "currency": "EUR"})),
        ("a threshold of minus zero", money_of({"amount": "-0.00", "currency": "EUR"})),
        ("a threshold that is a ratio", money_of({"amount": "1/3", "currency": "EUR"})),
        ("a threshold that is no decimal", money_of({"amount": "1,5", "currency": "EUR"})),
        ("a threshold finer than the currency", money_of({"amount": "150.000001", "currency": "EUR"})),
        ("a threshold with an exponent", money_of({"amount": "1.5e2", "currency": "JPY"})),
        ("a threshold in an unknown currency", money_of({"amount": "1", "currency": "XXZ"})),
        ("a threshold currency that is no string", money_of({"amount": "1", "currency": 978})),
        ("a min and a max", with_levy(min=bound("5"), max=bound("50"))),
        ("a min equal to the max", with_levy(min=bound("5"), max=bound("5.00"))),
        ("a min above the max", with_levy(min=bound("50.01"), max=bound("50"))),
        ("a min above the max, both written in USD", with_levy(min=bound("6", currency="USD"), max=bound("5", currency="USD"))),
        ("a min above the max, one currency written", with_levy(min=bound("6"), max=bound("5", currency="EUR"))),
        ("a min above the max in two currencies", with_levy(min=bound("6"), max=bound("5", currency="USD"))),
        ("a bound null", with_levy(min=None)),
        ("a bound that is a string", with_levy(max="5")),
        ("a bound with an unknown field", with_levy(min={**bound("5"), "of": []})),
        ("a bound without an amount", with_levy(min={"per": "line"})),
        ("a bound without per", with_levy(max={"amount": "5"})),
        ("an unknown per", with_levy(max=bound("5", "levy"))),
        ("a per that is no string", with_levy(max=bound("5", 1))),
        ("min and max of different per", with_levy(min=bound("5", "line"), max=bound("50", "document"), level="rate")),
        ("a bound that is a number", with_levy(min=bound(5))),
        ("a bound below zero", with_levy(min=bound("-5"))),
        ("a bound that is a ratio", with_levy(min=bound("1/3"))),
        ("a bound currency null", with_levy(min={**bound("5"), "currency": None})),
        ("a bound in an unknown currency", with_levy(min=bound("5", currency="XXZ"))),
        ("a bound off the step", with_levy(min=bound("5.001"))),
        ("a bound off the step, its currency written", with_levy(min=bound("5.001", currency="EUR"))),
        ("a bound in another currency off the step", with_levy(min=bound("5.001", currency="USD"))),
        ("a bound off the levy's own step", with_levy(max=bound("5.50"), own={"level": "line", "scale": 0})),
        ("a bound on the levy's own step", with_levy(max=bound("5"), own={"level": "line", "scale": 0})),
        *[(f"a min per {per} at level {level}", with_levy(level=level, min=bound("5", per)))
          for per in ("consignment", "document") for level in ("line", "rate", "document")],
        ("a bound per group, the levy's own level rate", with_levy(min=bound("5", "document"), own={"level": "rate"})),
        ("a bound per group, the levy's own level line", with_levy(level="rate", max=bound("5", "document"), own={"level": "line"})),
        ("a bound per line at level document", with_levy(level="document", min=bound("5"))),
        ("a condition, inclusive", with_levy("inclusive", when=[cond("line", ["price"], "over", "1")])),
        ("a min, inclusive", with_levy("inclusive", min=bound("5"))),
        ("a max, inclusive", with_levy("inclusive", max=bound("5"))),
        ("a condition on an earlier document levy", rule([levy("a", "1", level="document"),
            levy("b", "1", ["price"]) | {"when": [cond("line", ["a"], "over", "1")]}])),
        ("a condition of a document levy on a line levy", rule([levy("a", "1"),
            levy("b", "1", ["price"], level="document") | {"when": [cond("line", ["a"], "over", "1")]}])),
    ]
    return rows


def fx(source, target, at):
    return {"from": source, "to": target, "rate": at}


def parcel(identifier, levies, price, consignment=None, currency="EUR", **others):
    out = line(identifier, levies, currency, price=price, **others)
    if consignment is not None:
        out["consignment"] = consignment
    return out


def with_rates(rates, *lines):
    return {"lines": list(lines), "rates": rates}


def taxed(identifier, percent="10", base=None, when=None, **rest):
    """A levy with conditions, bounds or its own rounding."""
    out = levy(identifier, percent, base)
    if when is not None:
        out["when"] = when
    out.update(rest)
    return out


def condition_rows():
    rows = []
    for test in ("atLeast", "over", "upTo", "below"):
        for on in ("line", "consignment", "document"):
            duty = rule([taxed("duty", when=[cond(on, ["price"], test, "150")])])
            for label, last in (("under", "49.99"), ("at", "50"), ("over", "50.01")):
                for sign in ("", "-"):
                    if on == "line":
                        document = doc(parcel("1", ["duty"], f"{sign}1{last}", "p"))
                    elif on == "consignment":
                        document = doc(
                            parcel("1", ["duty"], f"{sign}{last}", "p"),
                            parcel("2", ["duty"], f"{sign}100", "p"),
                            parcel("3", ["duty"], f"{sign}60", "q"),
                        )
                    else:
                        document = doc(parcel("1", ["duty"], f"{sign}{last}"), parcel("2", ["duty"], f"{sign}100"))
                    rows.append((f"{test} on {on}, {label} the threshold{', negative' if sign else ''}", duty, document))
    usd = [fx("USD", "EUR", "0.92")]
    for test in ("atLeast", "below"):
        duty = rule([taxed("duty", when=[cond("line", ["price"], test, "150")])])
        rows.append((f"a converted amount is compared exactly, {test}", duty, with_rates(usd, parcel("1", ["duty"], "163.04", currency="USD"))))
    both = [cond("document", ["price"], "over", "100"), cond("document", ["price"], "upTo", "200")]
    band = rule([taxed("low", "1", when=both), taxed("rest", "2", when=[cond("document", ["price"], "over", "200")])])
    for price in ("100", "100.01", "200", "200.01", "-200", "-200.01"):
        rows.append((f"a band and what lies above it, {price}", band, doc(parcel("1", ["low", "rest"], price))))
    rows += [
        (
            "when empty is no when",
            rule([taxed("v", when=[])]),
            doc(parcel("1", ["v"], "10")),
        ),
        (
            "every condition is told, also after one failed",
            rule([taxed("v", when=[cond("line", ["price"], "over", "20"), cond("document", ["price"], "below", "100")])]),
            doc(parcel("1", ["v"], "10"), parcel("2", ["v"], "30")),
        ),
        (
            "the scope sums lines that don't name the levy",
            rule([taxed("duty", when=[cond("consignment", ["price"], "over", "150")])]),
            doc(parcel("1", ["duty"], "80", "p"), parcel("2", [], "75", "p"), parcel("3", ["duty"], "80", "q")),
        ),
        (
            "a signed sum, compared by its magnitude",
            rule([taxed("v", when=[cond("document", ["price"], "atLeast", "40")])]),
            doc(parcel("1", ["v"], "30"), parcel("2", ["v"], "-70")),
        ),
        (
            "of sums amounts and earlier levies, as rounded",
            rule(
                [
                    taxed("duty", "0.6", ["price"]),
                    taxed("vat", "20", ["price", "duty"], when=[cond("line", ["price", "duty"], "atLeast", "1.01")]),
                ]
            ),
            doc(parcel("1", ["duty", "vat"], "1.00"), parcel("2", ["vat"], "1.00"), parcel("3", ["duty", "vat"], "0.99")),
        ),
        (
            "a levy in of, over the lines of a document",
            rule([taxed("a", "10"), taxed("b", "10", ["price"], when=[cond("document", ["a"], "atLeast", "3")])]),
            doc(parcel("1", ["a", "b"], "10"), parcel("2", ["a"], "20"), parcel("3", ["b"], "50")),
        ),
        (
            "a failed cell has no amount in a later base",
            rule([taxed("a", "10", when=[cond("line", ["price"], "over", "100")]), taxed("b", "10", ["price", "a"])]),
            doc(parcel("1", ["a", "b"], "50"), parcel("2", ["a", "b"], "200")),
        ),
        (
            "all cells failed",
            rule([taxed("v", when=[cond("line", ["price"], "over", "100")])]),
            doc(parcel("1", ["v"], "50"), parcel("2", ["v"], "60")),
        ),
        (
            "a failed cell takes no part in the group",
            rule([taxed("v", "25", when=[cond("line", ["price"], "below", "1")])], level="rate"),
            doc(parcel("1", ["v"], "0.02"), parcel("2", ["v"], "5.02"), parcel("3", ["v"], "0.04")),
        ),
        (
            "a failed cell under unnecessary",
            rule([taxed("v", "25", when=[cond("line", ["price"], "atLeast", "1")])], mode="unnecessary"),
            doc(parcel("1", ["v"], "0.01"), parcel("2", ["v"], "4")),
        ),
        (
            "a condition of a levy at level document",
            rule(
                [
                    taxed("a", "7", ["price"]),
                    taxed("b", "3.5", ["price", "a"], when=[cond("line", ["a"], "over", "1")], rounding={"level": "document"}),
                    taxed("c", "1.1", ["price"], rounding={"level": "document"}),
                ]
            ),
            doc(parcel("1", ["a", "b", "c"], "10"), parcel("2", ["a", "b", "c"], "20")),
        ),
        (
            "a condition per consignment on a line without one",
            rule([taxed("v", when=[cond("consignment", ["price"], "over", "1")])]),
            doc(parcel("1", ["v"], "10")),
        ),
        (
            "a line that doesn't name the levy needs no consignment",
            rule([taxed("v", when=[cond("consignment", ["price"], "over", "1")])]),
            doc(parcel("1", ["v"], "10", "p"), parcel("2", [], "10")),
        ),
        ("an empty consignment", rule([]), doc(parcel("1", [], "10", ""))),
        ("a consignment that is no string", rule([]), doc(parcel("1", [], "10", 1))),
        ("a consignment null", rule([]), doc({**parcel("1", [], "10"), "consignment": None})),
        (
            "consignments are told apart by their whole value",
            rule([taxed("v", when=[cond("consignment", ["price"], "over", "100")])]),
            doc(parcel("1", ["v"], "60", "a"), parcel("2", ["v"], "60", "A"), parcel("3", ["v"], "60", "a ")),
        ),
    ]
    return rows


def bound_rows():
    rows = []
    for name, at in (("min", "5"), ("max", "50")):
        for per in ("line", "consignment", "document"):
            level = {} if per == "line" else {"rounding": {"level": "rate"}}
            fee = rule([taxed("fee", "10", **{name: bound(at, per)}, **level)])
            edge = int(at) * 10
            for label, total in (("under", edge - 1), ("at", edge), ("over", edge + 1)):
                for sign in ("", "-"):
                    if per == "line":
                        document = doc(parcel("1", ["fee"], f"{sign}{total}", "p"))
                    else:
                        document = doc(
                            parcel("1", ["fee"], f"{sign}{total - 7}", "p"),
                            parcel("2", ["fee"], f"{sign}7", "p"),
                            parcel("3", ["fee"], f"{sign}1", "q" if per == "consignment" else "p"),
                        )
                        if per == "document":
                            document["lines"][0] = parcel("1", ["fee"], f"{sign}{total - 8}", "p")
                    rows.append((f"{name} per {per}, {label} it{', negative' if sign else ''}", fee, document))
    fee = [taxed("fee", "0.5", min=bound("5", "document"), max=bound("50", "document"), rounding={"level": "rate"})]
    for label, prices in (
        ("raised", ("300", "100")),
        ("lowered", ("30000", "10000")),
        ("three equal lines", ("1", "1", "1")),
        ("a credit", ("-1", "-1", "-1")),
        ("a zero line", ("0", "300", "0")),
        ("only zero lines", ("0", "0")),
        ("opposite signs", ("300", "-100")),
        ("no lines", ()),
    ):
        rows.append((f"a fee per document, {label}", rule(fee), lines_of(prices, ("fee",))))
    two = [taxed("fee", "1", min=bound("10", "consignment"), rounding={"level": "rate"})]
    rows += [
        (
            "a min per consignment, opposite signs in two consignments",
            rule(two),
            doc(parcel("1", ["fee"], "100", "p"), parcel("2", ["fee"], "-100", "q"), parcel("3", ["fee"], "200", "p")),
        ),
        (
            "a bound per consignment on a line without one",
            rule(two),
            doc(parcel("1", ["fee"], "100")),
        ),
        (
            "a min of zero changes nothing",
            rule([taxed("v", min=bound("0"))]),
            doc(parcel("1", ["v"], "10"), parcel("2", ["v"], "0")),
        ),
        (
            "a max of zero",
            rule([taxed("v", max=bound("0"))]),
            doc(parcel("1", ["v"], "10"), parcel("2", ["v"], "-10"), parcel("3", ["v"], "0")),
        ),
        (
            "a max of zero per document",
            rule([taxed("v", max=bound("0", "document"), rounding={"level": "rate"})]),
            lines_of(("10", "0", "5"), ("v",)),
        ),
        (
            "a min of a zero exact value",
            rule([taxed("v", "0", min=bound("5"))]),
            doc(parcel("1", ["v"], "10")),
        ),
        (
            "a min of a negative percent",
            rule([taxed("w", "-1", min=bound("5"))]),
            doc(parcel("1", ["w"], "10"), parcel("2", ["w"], "-10")),
        ),
        (
            "min equal to max",
            rule([taxed("v", min=bound("2"), max=bound("2.00"))]),
            doc(parcel("1", ["v"], "1"), parcel("2", ["v"], "20"), parcel("3", ["v"], "99")),
        ),
        (
            "bounded before rounding, then the level rate",
            rule([taxed("v", "25", max=bound("0.01"))], level="rate"),
            lines_of(("0.02", "0.10", "0.02"), ("v",)),
        ),
        (
            "a min that leaves a remainder to spread",
            rule([taxed("v", "1", min=bound("0.10", "document"), rounding={"level": "rate"})]),
            lines_of(("1", "1", "1"), ("v",)),
        ),
        (
            "a bounded amount in a later base",
            rule([taxed("a", "1", min=bound("5")), taxed("b", "20", ["price", "a"])]),
            lines_of(("10",), ("a", "b")),
        ),
        (
            "a min doesn't apply to a failed cell",
            rule([taxed("v", "1", when=[cond("line", ["price"], "over", "100")], min=bound("5"))]),
            doc(parcel("1", ["v"], "50"), parcel("2", ["v"], "200")),
        ),
        (
            "a group bound over the cells whose conditions hold",
            rule([taxed("v", "1", when=[cond("line", ["price"], "over", "100")], min=bound("5", "document"), rounding={"level": "rate"})]),
            doc(parcel("1", ["v"], "-50"), parcel("2", ["v"], "200"), parcel("3", ["v"], "300")),
        ),
        (
            "a bound per line at level document",
            rule(
                [
                    taxed("a", "1", min=bound("0.05"), rounding={"level": "document"}),
                    taxed("b", "1.5", ["price"], max=bound("0.02"), rounding={"level": "document"}),
                ]
            ),
            lines_of(("1.07", "2.13"), ("a", "b")),
        ),
        (
            "a bound on a levy rounded to whole units",
            rule([taxed("v", "10", max=bound("5"), rounding={"level": "line", "scale": 0})]),
            lines_of(("44.99", "60"), ("v",)),
        ),
    ]
    return rows


def foreign_rows():
    usd = [fx("USD", "EUR", "0.92")]
    both = usd + [fx("EUR", "USD", "1.0869"), fx("JPY", "EUR", "0.0063"), fx("KWD", "EUR", "3")]
    vat = rule([levy("vat", "20")])
    two = rule([levy("vat", "20", ["price", "freight"])], amounts=["price", "freight"])
    rows = [
        ("a foreign amount", vat, with_rates(usd, parcel("1", ["vat"], "163.04", currency="USD"))),
        ("a foreign credit", vat, with_rates(usd, parcel("1", ["vat"], "-163.04", currency="USD"))),
        ("a foreign zero", vat, with_rates(usd, parcel("1", ["vat"], "0", currency="USD"))),
        ("a foreign zero without its rate", vat, with_rates([], parcel("1", ["vat"], "0", currency="USD"))),
        ("a foreign amount with no rates", vat, doc(parcel("1", ["vat"], "10", currency="USD"))),
        ("only the rate the other way round", vat, with_rates([fx("EUR", "USD", "1.0869")], parcel("1", ["vat"], "10", currency="USD"))),
        (
            "no chaining",
            vat,
            with_rates([fx("GBP", "USD", "1.3"), fx("USD", "EUR", "0.92")], parcel("1", ["vat"], "10", currency="GBP")),
        ),
        ("a rate nobody needs", vat, with_rates(both, parcel("1", ["vat"], "10"))),
        ("rates empty", vat, with_rates([], parcel("1", ["vat"], "10"))),
        ("rates null", vat, with_rates(None, parcel("1", ["vat"], "10"))),
        ("rates not a list", vat, with_rates({}, parcel("1", ["vat"], "10"))),
        ("a rate that is none", vat, with_rates(["USD/EUR"], parcel("1", ["vat"], "10"))),
        ("a rate null", vat, with_rates([None], parcel("1", ["vat"], "10"))),
        ("two rates for one pair", vat, with_rates([fx("USD", "EUR", "0.92"), fx("USD", "EUR", "0.93")], parcel("1", ["vat"], "10"))),
        ("one rate twice", vat, with_rates(usd + usd, parcel("1", ["vat"], "10"))),
        ("a rate from a currency to itself", vat, with_rates([fx("EUR", "EUR", "1")], parcel("1", ["vat"], "10"))),
        (
            "three currencies, each at its own rate",
            two,
            with_rates(
                both,
                line("1", ["vat"], "USD", price="10.01", freight="1.99"),
                {"id": "2", "levies": ["vat"], "amounts": {
                    "price": {"amount": "1001", "currency": "JPY"},
                    "freight": {"amount": "0.335", "currency": "KWD"}}},
            ),
        ),
        (
            "rounded to the rule's step, off it before",
            rule([levy("vat", "20")], increment=5),
            with_rates(usd, parcel("1", ["vat"], "163.00", currency="USD")),
        ),
        (
            "one currency at two scales, summed over the document",
            rule([taxed("v", when=[cond("document", ["price"], "over", "2.004", "USD")])]),
            with_rates(usd, parcel("1", ["v"], "1.00", currency="USD"), parcel("2", ["v"], "1.005", currency="USD")),
        ),
        (
            "rounded to the rule's scale of 0",
            rule([levy("vat", "20")], scale=0),
            with_rates(usd, parcel("1", ["vat"], "163.04", currency="USD")),
        ),
        (
            "written at more decimals than its currency",
            vat,
            with_rates(usd, parcel("1", ["vat"], "10.0050", currency="USD")),
        ),
        (
            "a ratio as a rate",
            vat,
            with_rates([fx("USD", "EUR", "2/3")], parcel("1", ["vat"], "10", currency="USD")),
        ),
        (
            "a conversion under unnecessary",
            rule([levy("vat", "20")], mode="unnecessary"),
            with_rates(usd, parcel("1", ["vat"], "163.04", currency="USD")),
        ),
        (
            "an exact conversion under unnecessary",
            rule([levy("vat", "25")], mode="unnecessary"),
            with_rates(usd, parcel("1", ["vat"], "100", currency="USD")),
        ),
        (
            "a foreign gross, inclusive",
            rule([levy("vat", "20")], "inclusive"),
            with_rates(usd, parcel("1", ["vat"], "163.04", currency="USD"), parcel("2", ["vat"], "0.07", currency="USD")),
        ),
        (
            "a foreign amount of a line that names nothing",
            vat,
            with_rates(usd, parcel("1", [], "10", currency="USD")),
        ),
    ]
    for mode in MODES[:5]:
        rows.append(
            (
                f"a tie in a conversion, {mode}",
                rule([], mode=mode),
                with_rates([fx("USD", "EUR", "0.5")], parcel("1", [], "0.05", currency="USD"), parcel("2", [], "-0.07", currency="USD")),
            )
        )
    # thresholds
    to_usd = [cond("consignment", ["price"], "over", "150", "USD")]
    duty = rule([taxed("duty", "4.7", when=to_usd)])
    eur = [fx("EUR", "USD", "1.1")]
    rows += [
        ("a threshold in another currency", duty, with_rates(eur, parcel("1", ["duty"], "136.37", "p"))),
        ("a threshold in another currency, not reached", duty, with_rates(eur, parcel("1", ["duty"], "136.36", "p"))),
        ("a threshold without its rate", duty, doc(parcel("1", ["duty"], "136.37", "p"))),
        ("a threshold without its rate, the amount zero", duty, doc(parcel("1", ["duty"], "0", "p"))),
        ("a threshold of a levy no line names needs no rate", duty, doc(parcel("1", [], "136.37"))),
        (
            "a threshold's rate is needed after another condition failed",
            rule([taxed("v", when=[cond("line", ["price"], "over", "1000"), cond("line", ["price"], "over", "1", "USD")])]),
            doc(parcel("1", ["v"], "10")),
        ),
        (
            "amounts in the threshold's currency are not converted",
            duty,
            with_rates(usd, parcel("1", ["duty"], "151", "p", currency="USD")),
        ),
        (
            "each amount straight into the threshold's currency",
            rule([taxed("v", when=[cond("document", ["price"], "atLeast", "100", "USD")])]),
            with_rates(
                both + [fx("JPY", "USD", "0.007")],
                parcel("1", ["v"], "50", currency="USD"),
                parcel("2", ["v"], "20"),
                parcel("3", ["v"], "1000", currency="JPY"),
            ),
        ),
        (
            "a levy in of needs the rate from the rule's currency",
            rule([levy("a", "10", ["price"]), taxed("b", when=[cond("line", ["a"], "over", "1", "USD")])]),
            doc(parcel("1", ["b"], "20")),
        ),
        (
            "a levy in of no line names, its rate listed",
            rule([levy("a", "10", ["price"]), taxed("b", when=[cond("line", ["a"], "over", "1", "USD")])]),
            with_rates(eur, parcel("1", ["b"], "20")),
        ),
        (
            "threshold rates once a levy, sorted by the codes",
            rule(
                [
                    taxed("a", when=[cond("document", ["price"], "over", "1", "KWD"), cond("document", ["price"], "over", "2", "USD")]),
                    taxed("b", when=[cond("document", ["price"], "over", "1", "USD")]),
                ]
            ),
            with_rates(
                both + [fx("EUR", "KWD", "0.33"), fx("JPY", "KWD", "0.002"), fx("JPY", "USD", "0.007"), fx("USD", "KWD", "0.3")],
                parcel("1", ["a", "b"], "20"),
                parcel("2", ["a", "b"], "20", currency="JPY"),
                parcel("3", ["a", "b"], "20", currency="USD"),
                parcel("4", ["a", "b"], "20", currency="JPY"),
            ),
        ),
        (
            "amounts first, then each levy's thresholds and bounds",
            rule(
                [
                    taxed("z", when=[cond("line", ["price"], "over", "1", "USD")], min=bound("1", currency="USD"), max=bound("9", currency="KWD")),
                    taxed("a", "5", ["price"], min=bound("2", currency="JPY")),
                ]
            ),
            with_rates(both + [fx("KWD", "USD", "3.25")], line("2", ["a", "z"], "USD", price="100"), parcel("1", ["z"], "30", currency="KWD")),
        ),
    ]
    # bounds
    for name, at in (("min", "5"), ("max", "1")):
        fee = rule([taxed("fee", "1", **{name: bound(at, currency="USD")})])
        rows += [
            (f"a {name} in another currency", fee, with_rates(usd, parcel("1", ["fee"], "200"), parcel("2", ["fee"], "-200"))),
            (f"a {name} in another currency without its rate", fee, doc(parcel("1", ["fee"], "200"))),
            (f"a {name} in another currency, no line names the levy", fee, doc(parcel("1", [], "200"))),
            (f"a {name} in another currency, only zero cells", fee, with_rates(usd, parcel("1", ["fee"], "0"))),
        ]
    group = rule([taxed("fee", "0.5", min=bound("5", "document", "USD"), max=bound("50.00", "document", "USD"), rounding={"level": "rate"})])
    rows += [
        ("bounds in another currency per document", group, with_rates(usd, parcel("1", ["fee"], "300"), parcel("2", ["fee"], "100"))),
        (
            "a min above the max once converted",
            rule([taxed("v", min=bound("6"), max=bound("6", currency="USD"))]),
            with_rates(usd, parcel("1", ["v"], "10")),
        ),
        (
            "a min above the max once converted, only zero cells",
            rule([taxed("v", min=bound("6"), max=bound("6", currency="USD"))]),
            with_rates(usd, parcel("1", ["v"], "0")),
        ),
        (
            "a min not above the max once converted",
            rule([taxed("v", min=bound("6", currency="USD"), max=bound("6"))]),
            with_rates(usd, parcel("1", ["v"], "10")),
        ),
        (
            "a min and max equal once rounded",
            rule([taxed("v", min=bound("5.52"), max=bound("6", currency="USD"))]),
            with_rates(usd, parcel("1", ["v"], "10")),
        ),
        (
            "a bound rounded to the levy's step with its mode",
            rule([taxed("v", "1", max=bound("2", currency="USD"), rounding={"level": "line", "scale": 0, "mode": "trunc"})]),
            with_rates(usd, parcel("1", ["v"], "500")),
        ),
        (
            "a bound under unnecessary, the levy's cell zero",
            rule([taxed("v", min=bound("0.01", currency="USD"))], mode="unnecessary"),
            with_rates(usd, parcel("1", ["v"], "0")),
        ),
        (
            "a bound of a levy whose cells all failed",
            rule([taxed("v", when=[cond("line", ["price"], "over", "100")], min=bound("5", currency="USD"))]),
            with_rates(usd, parcel("1", ["v"], "10")),
        ),
    ]
    return rows


def random_full_row(generator, number):
    """Conditions, bounds, consignments and foreign amounts together."""
    codes = ("EUR", "USD", "JPY", "KWD")
    foreign = generator.random() < 0.5
    values_per = {"USD": "0.92", "JPY": "0.0063", "KWD": "3"}
    rates = []
    if foreign:
        for source in codes:
            for target in codes:
                if source != target and generator.random() < 0.98:
                    at = values_per[source] if target == "EUR" else generator.choice(("1.1", "0.5", "150", "1/3", "7/9"))
                    rates.append(fx(source, target, at))
    amounts = ["price", "freight"][: generator.choice((1, 1, 2))]
    level = generator.choice(("line", "line", "rate", "document"))
    levies, names = [], list(amounts)
    for index in range(generator.randint(1, 4)):
        base = generator.sample(names, generator.randint(1, len(names))) if generator.random() < 0.6 else None
        extra = {}
        own = generator.choice(("line", "rate", "document")) if generator.random() < 0.3 else None
        if own == "document" or (own is None and level == "document"):
            own = None
        effective = own or level
        if own is not None:
            extra["rounding"] = {"level": own}
        when = []
        if generator.random() < 0.6:
            for _ in range(generator.randint(1, 2)):
                currency = generator.choice(codes) if foreign and generator.random() < 0.3 else "EUR"
                of = generator.sample(names, generator.randint(1, len(names)))
                at = generator.choice(("0", "1", "5", "10", "20", "30.5", "100", "150", "1000"))
                when.append(cond(generator.choice(("line", "consignment", "document")), of, generator.choice(("atLeast", "over", "upTo", "below")), at, currency))
        if generator.random() < 0.55:
            per = generator.choice(("line", "consignment", "document")) if effective == "rate" else "line"
            low, high = sorted(generator.sample((0, 1, 2, 5, 10, 25), 2))
            currency = generator.choice(codes[1:2]) if foreign and generator.random() < 0.3 else None
            kind = generator.choice(("min", "max", "both"))
            if kind != "max":
                extra["min"] = bound(str(low), per, currency)
            if kind != "min":
                extra["max"] = bound(str(high), per, currency)
        identifier = f"l{index}"
        percent = generator.choice(("0", "5", "7.7", "10", "20", "33", "100", "-5", "1/3", "12.5"))
        levies.append(taxed(identifier, percent, base, when or None, **extra))
        names.append(identifier)
    # document levies (all at the rule's level) can't be named later
    together = {one["id"] for one in levies if one.get("rounding", {"level": level})["level"] == "document"}
    for one in levies:
        if "base" in one:
            one["base"] = [n for n in one["base"] if n not in together] or [amounts[0]]
        for condition in one.get("when", []):
            condition["of"] = [n for n in condition["of"] if n not in together] or [amounts[0]]
    sign = generator.choice((1, 1, -1, 0))
    lines = []
    for index in range(generator.randint(1, 6)):
        values = {}
        for name in amounts:
            currency = generator.choice(codes) if foreign and generator.random() < 0.3 else "EUR"
            scale = EXPONENT[currency]
            units = generator.choice((0, 1, 5, 10, 20, 100, 150, 1000)) * 10**scale
            units += generator.choice((0, 0, 1, -1, generator.randint(0, 5000)))
            direction = sign if sign else generator.choice((1, -1))
            units = abs(units) * direction
            digits = str(abs(units)).rjust(scale + 1, "0")
            if scale:
                digits = f"{digits[:-scale]}.{digits[-scale:]}"
            values[name] = {"amount": ("-" if units < 0 else "") + digits, "currency": currency}
        named = [one["id"] for one in levies if generator.random() < 0.85]
        one = {"id": str(index), "amounts": values, "levies": named}
        if generator.random() < 0.97:
            one["consignment"] = generator.choice(("p", "q"))
        lines.append(one)
    document = with_rates(rates, *lines) if foreign else doc(*lines)
    mode = generator.choice(MODES[:5])
    return (
        f"random conditions {number}",
        rule(levies, amounts=None if amounts == ["price"] else amounts, level=level, mode=mode),
        document,
    )


def per_unit(amount, unit="kg", currency=None):
    return {"perUnit": {"amount": amount, "unit": unit, **({} if currency is None else {"currency": currency})}}


def pc(percent):
    return {"percent": percent}


def rated(identifier, rate, base=None, **rest):
    out = {"id": identifier, "rate": rate, **rest}
    if base is not None:
        out["base"] = base
    return out


def nested(depth, leaf=None):
    """A rate `depth` rates deep."""
    rate = leaf or pc("1")
    for level in range(depth - 1):
        rate = {("sum", "greatest", "least")[level % 3]: [rate]}
    return rate


def rate_rule_rows():
    def one(rate, prices="exclusive", **rest):
        return rule([rated("a", rate, **rest)], prices)

    pu = per_unit("2")
    rows = [
        ("a specific rate", one(pu)),
        ("a specific rate in another currency", one(per_unit("2", currency="USD"))),
        ("a specific rate in the rule's currency, written", one(per_unit("2", currency="EUR"))),
        ("a specific amount below zero", one(per_unit("-2"))),
        ("a specific amount finer than the currency", one(per_unit("0.000012345"))),
        ("a specific amount with an exponent", one(per_unit("2e3"))),
        ("a unit with a space", one(per_unit("2", " kg net "))),
        ("a sum", one({"sum": [pc("5"), pu]})),
        ("a greatest", one({"greatest": [pc("10"), pu]})),
        ("a least", one({"least": [pc("10"), pu]})),
        ("lists of one rate", one({"sum": [{"greatest": [{"least": [pu]}]}]})),
        ("ten rates deep", one(nested(10))),
        ("eleven rates deep", one(nested(11))),
        ("a specific rate ten deep", one(nested(10, per_unit("1")))),
        ("forty rates deep", one(nested(40))),
        ("an empty rate", one({})),
        ("an empty rate in a sum", one({"sum": [pu, {}]})),
        ("two kinds in one rate", one({**pu, **pc("1")})),
        ("two kinds, both lists", one({"sum": [pu], "least": [pu]})),
        ("an unknown kind", one({"perUnits": pu["perUnit"]})),
        ("a rate that is a string", one("10")),
        ("a rate that is null", one(None)),
        ("a rate in a list that is a string", one({"sum": ["10"]})),
        ("a rate in a list that is null", one({"greatest": [None]})),
        ("an empty sum", one({"sum": []})),
        ("an empty greatest", one({"greatest": []})),
        ("an empty least", one({"least": []})),
        ("a sum that is no list", one({"sum": pu})),
        ("a least that is null", one({"least": None})),
        ("perUnit that is a string", one({"perUnit": "2"})),
        ("perUnit that is null", one({"perUnit": None})),
        ("perUnit without an amount", one({"perUnit": {"unit": "kg"}})),
        ("perUnit without a unit", one({"perUnit": {"amount": "2"}})),
        ("perUnit with an unknown field", one({"perUnit": {**pu["perUnit"], "per": "1"}})),
        ("an amount that is a number", one({"perUnit": {"amount": 2, "unit": "kg"}})),
        ("an amount that is a ratio", one(per_unit("1/3"))),
        ("an amount that is no decimal", one(per_unit("2,5"))),
        ("an empty unit", one(per_unit("2", ""))),
        ("a unit that is a number", one({"perUnit": {"amount": "2", "unit": 1}})),
        ("an unknown specific currency", one(per_unit("2", currency="XXZ"))),
        ("a specific currency that is no string", one({"perUnit": {"amount": "2", "unit": "kg", "currency": 1}})),
        ("a specific currency that is null", one({"perUnit": {"amount": "2", "unit": "kg", "currency": None}})),
        ("a specific rate, inclusive", one(pu, "inclusive")),
        ("a sum, inclusive", one({"sum": [pc("5"), {"sum": [pu]}]}, "inclusive")),
        ("a greatest, inclusive", one({"greatest": [pu]}, "inclusive")),
        ("a least, inclusive", one({"least": [pu]}, "inclusive")),
        ("a greatest inside a sum, inclusive", one({"sum": [{"greatest": [pu]}]}, "inclusive")),
        ("a specific rate without the price in base, inclusive",
         rule([rated("a", pu), rated("b", pu, ["a"])], "inclusive")),
        ("a specific rate with conditions and bounds", one(
            pu, when=[cond("line", ["price"], "over", "1")], min=bound("1"), max=bound("9"))),
        ("a compound rate with its own rounding", one({"greatest": [pc("1"), pu]}, rounding={"level": "rate"})),
    ]
    return rows


def goods(identifier, levies, price, quantity=None, currency="EUR", consignment=None, **others):
    out = line(identifier, levies, currency, price=price, **others)
    if quantity is not None:
        out["quantity"] = quantity
    if consignment is not None:
        out["consignment"] = consignment
    return out


def kind_rows():
    pu = per_unit("2")
    rows = []

    def add(description, levies, *lines, rates=None, prices="exclusive", **rest):
        document = doc(*lines) if rates is None else with_rates(rates, *lines)
        rows.append((description, rule(levies, prices, **rest), document))

    cif = ["goods", "freight", "insurance"]
    usd = fx("USD", "EUR", "0.92")
    sale = {
        "id": "1",
        "amounts": {n: {"amount": v, "currency": "USD"} for n, v in (("goods", "1000"), ("freight", "120"), ("insurance", "8"))},
        "levies": ["duty", "vat"],
    }
    for quantity, label in (("60", "the design's example"), ("50", "the specific part below the value of CIF")):
        for base, on in ((cif, "CIF"), (["goods"], "FOB")):
            add(f"{label}, duty on {on}",
                [rated("duty", {"greatest": [pc("10"), per_unit("2")]}, base), rated("vat", pc("20"), cif + ["duty"])],
                {**sale, "quantity": {"kg": quantity}}, rates=[usd], amounts=cif)

    a = [rated("a", pu)]
    for quantity in ("12.50", "0012.5", "+12.5", "125e-1", "1e2", "0", "-0", "0.000001"):
        add(f"a quantity written {quantity}", a, goods("1", ["a"], "100", {"kg": quantity}))
    add("a credit note's quantity", a, goods("1", ["a"], "-100", {"kg": "-12.5"}))
    add("a negative specific amount", [rated("a", per_unit("-0.35"))], goods("1", ["a"], "100", {"kg": "3"}))
    add("a specific amount of many decimals", [rated("a", per_unit("0.0000045"))], goods("1", ["a"], "1", {"kg": "1234567"}))
    add("a unit with a space is another unit", [rated("a", per_unit("1", "kg "))], goods("1", ["a"], "1", {"kg": "1"}))
    add("a unit compared with its spaces", [rated("a", per_unit("1", "kg "))], goods("1", ["a"], "1", {"kg ": "2", "kg": "9"}))
    add("units no levy uses", a, goods("1", ["a"], "1", {"l": "4", "kg": "3"}), goods("2", [], "1", {"m": "-1"}))
    add("a missing unit", a, goods("1", ["a"], "1", {"l": "4"}))
    add("no quantity at all", a, goods("1", ["a"], "1"))
    add("a missing unit although the condition fails",
        [rated("a", pu, when=[cond("line", ["price"], "over", "100")])], goods("1", ["a"], "1"))
    add("a missing unit in a branch not picked",
        [rated("a", {"greatest": [pc("100"), per_unit("0", "l")]})], goods("1", ["a"], "1", {"kg": "1"}))
    two_units = [rated("a", {"sum": [per_unit("1"), per_unit("0", "l")]})]
    add("a missing second unit of a rate", two_units, goods("1", ["a"], "1", {"kg": "1"}))
    for label, value in (("a number", 1), ("null", None)):
        add(f"a quantity that is {label}", a, goods("1", ["a"], "1", {"kg": "1", "l": value}))
    for label, value in (("a ratio", "1/2"), ("no decimal", "1,5"), ("empty", "")):
        add(f"a quantity that is {label}", a, goods("1", ["a"], "1", {"kg": "1", "l": value}))
    add("an empty unit", a, goods("1", ["a"], "1", {"kg": "1", "": "1"}))
    add("quantities that are no object", a, goods("1", [], "1", ["1"]))
    add("quantities of a line without levies", [], goods("1", [], "1", {"kg": "5"}))

    both = [rated("a", {"sum": [pc("0"), pu]})]
    add("a quantity left positive on a credit", both, goods("1", ["a"], "-10", {"kg": "1"}))
    add("a quantity negative on a sale", both, goods("1", ["a"], "10", {"kg": "-1"}))
    add("opposite signs although the condition fails",
        [rated("a", pu, when=[cond("line", ["price"], "over", "100")])], goods("1", ["a"], "-10", {"kg": "1"}))
    add("opposite signs in a unit of a branch not picked",
        [rated("a", {"greatest": [pc("100"), per_unit("0", "l")]})], goods("1", ["a"], "10", {"kg": "1", "l": "-1"}))
    add("opposite signs in the second unit of a rate only", two_units, goods("1", ["a"], "10", {"kg": "1", "l": "-1"}))
    add("opposite signs in a unit no levy of the line uses", a, goods("1", ["a"], "10", {"kg": "1", "l": "-1"}))
    add("opposite signs on a line that names no specific levy",
        [rated("a", pu), rated("b", pc("1"))], goods("1", ["b"], "-10", {"kg": "1"}))
    for sign in ("", "-"):
        add(f"free goods with a quantity {sign or '+'}3", a, goods("1", ["a"], "0", {"kg": f"{sign}3"}))
        add(f"no quantity of goods priced {sign or '+'}10", a, goods("1", ["a"], f"{sign}10", {"kg": "0"}))
    ad = ["price", "discount"]
    add("the sum of all amounts gives the sign, not the price",
        [rated("a", pu, ["price"])], line("1", ["a"], price="10", discount="-20") | {"quantity": {"kg": "-1"}}, amounts=ad)
    add("the price alone doesn't give the sign",
        [rated("a", pu, ["price"])], line("1", ["a"], price="10", discount="-20") | {"quantity": {"kg": "1"}}, amounts=ad)
    add("an amount that converts to zero passes either sign", a,
        goods("1", ["a"], "0.001", {"kg": "-1"}, currency="USD"), rates=[usd])

    def two(kind, first, second):
        return [rated("a", {kind: [first, second]})]

    one_kg = goods("1", ["a"], "100", {"kg": "1"})
    for kind in ("greatest", "least"):
        add(f"{kind}, a tie takes the first", two(kind, pc("10"), per_unit("10")), one_kg)
        add(f"{kind}, a tie the other way round", two(kind, per_unit("10"), pc("10")), one_kg)
        add(f"{kind} of two below zero", two(kind, pc("-10"), per_unit("-12")), one_kg)
        add(f"{kind} on a credit note", two(kind, pc("10"), per_unit("12")), goods("1", ["a"], "-100", {"kg": "-1"}))
        add(f"{kind} of candidates of opposite signs", two(kind, pc("10"), per_unit("-1")), one_kg)
        add(f"{kind} with a candidate of zero below", two(kind, pc("0"), per_unit("-3")), one_kg)
        add(f"{kind} with a candidate of zero above", two(kind, pc("0"), per_unit("3")), one_kg)
        add(f"{kind} of a ratio and a decimal", two(kind, pc("1/3"), per_unit("0.333333")), goods("1", ["a"], "100", {"kg": "100"}))
    add("opposite signs in a branch not picked",
        two("greatest", pc("100"), {"least": [pc("1"), per_unit("-1")]}), one_kg)
    add("a sum of opposite signs is allowed", two("sum", pc("10"), per_unit("-1")), one_kg)
    add("picks of every greatest and least, unpicked too", [rated("a", {"greatest": [
        {"least": [pc("1"), per_unit("2")]},
        {"sum": [{"greatest": [pc("3"), per_unit("9")]}, {"least": [per_unit("5"), pc("4")]}]},
        {"greatest": [pc("2"), per_unit("1")]},
    ]})], one_kg)
    add("quantities in the order of the rate, unpicked too", [rated("a", {"greatest": [
        per_unit("1", "l"), {"sum": [per_unit("1", "kg"), per_unit("2", "l"), per_unit("0", "m")]}]})],
        goods("1", ["a"], "1", {"m": "7.0", "kg": "3", "l": "2.50", "x": "1"}))

    duty = per_unit("0.335", "kg", "USD")
    add("a specific rate in another currency isn't rounded", [rated("a", duty)],
        goods("1", ["a"], "10", {"kg": "3"}), rates=[usd])
    add("a specific rate in another currency without its rate", [rated("a", duty)],
        goods("1", ["a"], "10", {"kg": "3"}), rates=[fx("EUR", "USD", "1.1")])
    add("the same of a quantity of zero", [rated("a", duty)], goods("1", ["a"], "10", {"kg": "0"}))
    add("the same although the condition fails", [rated("a", duty, when=[cond("line", ["price"], "over", "100")])],
        goods("1", ["a"], "10", {"kg": "3"}))
    add("listed although the condition fails", [rated("a", duty, when=[cond("line", ["price"], "over", "100")])],
        goods("1", ["a"], "10", {"kg": "3"}), rates=[usd])
    add("a levy no line names needs no specific rate", [rated("a", duty), rated("b", pc("1"))],
        goods("1", ["b"], "10"))
    add("a levy no line names needs no rate for its threshold or bound",
        [rated("a", pc("1"), when=[cond("line", ["price"], "over", "1", "GBP")], min=bound("1", currency="USD")),
         rated("b", pc("1"))], goods("1", ["b"], "10"))
    add("a levy no line names has no min above its max found",
        [rated("a", pc("1"), min=bound("5", currency="USD"), max=bound("1")), rated("b", pc("1"))],
        goods("1", ["b"], "10"), rates=[usd])
    gbp = fx("GBP", "EUR", "1.2")
    add("specific rates listed once per levy and pair, by currency codes",
        [rated("a", {"sum": [per_unit("1", "kg", "USD"), per_unit("2", "kg", "GBP"), per_unit("3", "l", "USD"), per_unit("1", "l", "EUR")]},
               when=[cond("line", ["price"], "atLeast", "1", "USD")], min=bound("1", currency="GBP")),
         rated("b", per_unit("1", "kg", "USD"))],
        goods("1", ["a", "b"], "10", {"kg": "1", "l": "1"}), goods("2", ["a", "b"], "20", {"kg": "1", "l": "2"}),
        rates=[usd, gbp, fx("EUR", "USD", "1.1")])

    add("a failed condition has no quantities and no picks",
        [rated("a", {"greatest": [pc("10"), pu]}, when=[cond("line", ["price"], "over", "100")])],
        goods("1", ["a"], "10", {"kg": "3"}), goods("2", ["a"], "200", {"kg": "3"}))
    add("no opposite signs looked for where the condition fails",
        [rated("a", {"greatest": [pc("10"), per_unit("-1")]}, when=[cond("line", ["price"], "over", "100")])],
        goods("1", ["a"], "10", {"kg": "3"}))
    add("import tax on the rounded specific duty", [rated("duty", per_unit("0.105")), rated("vat", pc("20"), ["price", "duty"])],
        goods("1", ["duty", "vat"], "10.02", {"kg": "1"}))
    add("a condition on a specific levy as rounded",
        [rated("duty", per_unit("0.104")), rated("b", pc("10"), when=[cond("line", ["duty"], "atLeast", "0.104")])],
        goods("1", ["duty", "b"], "10", {"kg": "1"}))

    heavy = lambda *kg: [goods(str(i), ["a"], "1", {"kg": k}, consignment="p" if i % 2 else "q") for i, k in enumerate(kg)]
    for level in ("line", "rate", "document"):
        add(f"specific amounts of unlike quantities, per {level}", [rated("a", per_unit("0.01"))],
            *heavy("0.5", "0.25", "1.125", "3.1415926", "0.7"), level=level)
    add("a min and a max per line", [rated("a", pu, min=bound("5"), max=bound("9"))], *heavy("1", "3.5", "6", "0"))
    add("a min per line of a zero value", [rated("a", pu, min=bound("5"))], *heavy("0"))
    add("a min of a greatest, not of its candidates", [rated("a", {"greatest": [pc("10"), pu]}, min=bound("5"))],
        goods("1", ["a"], "10", {"kg": "2"}))
    add("a max of a sum, not of its parts", [rated("a", {"sum": [pc("40"), pu]}, max=bound("5"))],
        goods("1", ["a"], "10", {"kg": "1"}))
    for per in ("consignment", "document"):
        for label, limit in (("min", bound("10", per)), ("max", bound("2", per))):
            add(f"a {label} per {per} over unlike quantities", [rated("a", per_unit("1.5"), **{label: limit})],
                *heavy("0.5", "0.25", "1.125", "0.3333", "2", "0"), level="rate")
    add("a bound per consignment over amounts of both signs", [rated("a", {"sum": [pc("-100"), pu]}, min=bound("1", "consignment"))],
        *heavy("0.1", "5", "5", "9"), level="rate")
    add("a specific rate with its own rounding", [rated("a", per_unit("0.55"), rounding={"level": "rate", "scale": 0, "mode": "expand"})],
        *heavy("1", "1", "1"))
    add("a specific rate under unnecessary, exact", [rated("a", per_unit("0.25"))], *heavy("2", "4"), mode="unnecessary")
    add("a specific rate under unnecessary, not exact", [rated("a", per_unit("0.25"))], *heavy("2", "0.1"), mode="unnecessary")

    inc = [rated("duty", per_unit("0.50")), rated("vat", pc("20"), ["price", "duty"])]
    both_levies = ["duty", "vat"]
    add("inclusive, a specific duty and tax on it", inc, goods("1", both_levies, "12", {"kg": "3"}), prices="inclusive")
    add("inclusive, free goods with a duty", inc, goods("1", both_levies, "0", {"kg": "3"}), prices="inclusive")
    add("inclusive, a price below the duty", inc, goods("1", both_levies, "1", {"kg": "3"}), prices="inclusive")
    add("inclusive, a credit note", inc, goods("1", both_levies, "-12", {"kg": "-3"}), prices="inclusive")
    add("inclusive, opposite signs", inc, goods("1", both_levies, "-12", {"kg": "3"}), prices="inclusive")
    add("inclusive, a missing unit", inc, goods("1", both_levies, "12"), prices="inclusive")
    add("inclusive, tax on tax over a specific duty",
        [rated("a", per_unit("10")), rated("b", pc("10"), ["price", "a"]), rated("c", pc("10"), ["price", "b"])],
        goods("1", ["a", "b", "c"], "100.00", {"kg": "1"}), prices="inclusive")
    for level in ("line", "rate", "document"):
        add(f"inclusive, unlike quantities in one group, per {level}", inc,
            goods("1", both_levies, "1.00", {"kg": "0.333"}), goods("2", both_levies, "2.00", {"kg": "0.1"}),
            goods("3", ["vat"], "3.00"), goods("4", both_levies, "0.05", {"kg": "1.00001"}),
            prices="inclusive", level=level)
    add("inclusive, a sum of percent and specific parts",
        [rated("a", {"sum": [pc("10"), per_unit("1", "kg", "USD"), {"sum": [pc("5"), per_unit("0.2", "l")]}]})],
        goods("1", ["a"], "10", {"kg": "2", "l": "1.5"}), rates=[usd], prices="inclusive")
    add("inclusive, a specific rate without its rate", [rated("a", per_unit("1", "kg", "USD"))],
        goods("1", ["a"], "10", {"kg": "2"}), prices="inclusive")
    add("inclusive, under unnecessary", [rated("a", per_unit("0.25"))],
        goods("1", ["a"], "10", {"kg": "4"}), prices="inclusive", mode="unnecessary")
    return rows


def random_rate(generator, currencies, depth, inclusive):
    """Percent and specific parts, nested."""
    kinds = ["percent", "percent", "perUnit", "perUnit"]
    if depth < 3:
        kinds += ["sum"] + ([] if inclusive else ["greatest", "least"]) * 1
    kind = generator.choice(kinds)
    if kind == "percent":
        return pc(generator.choice(("0", "5", "7.7", "10", "20", "1/3", "100", "-5")))
    if kind == "perUnit":
        amount = generator.choice(("0", "0.01", "0.105", "0.5", "1", "2", "12.345", "-0.2"))
        return per_unit(amount, generator.choice(("kg", "l")), generator.choice(currencies))
    return {kind: [random_rate(generator, currencies, depth + 1, inclusive) for _ in range(generator.randint(1, 3))]}


def random_kind_row(generator, number):
    """Rates of every kind, with quantities, conditions, bounds, levels and both price kinds."""
    inclusive = generator.random() < 0.3
    foreign = generator.random() < 0.4
    currencies = (None, None, "USD", "JPY") if foreign else (None,)
    level = generator.choice(("line", "line", "rate", "document"))
    levies, names = [], ["price"]
    for index in range(generator.randint(1, 3)):
        identifier = f"l{index}"
        base = None
        if generator.random() < 0.5:
            base = generator.sample(names, generator.randint(1, len(names)))
            if inclusive and "price" not in base:
                base.append("price")
        extra = {}
        if not inclusive:
            own = generator.choice(("line", "rate")) if generator.random() < 0.25 else None
            if own:
                extra["rounding"] = {"level": own}
            if generator.random() < 0.35:
                extra["when"] = [cond(generator.choice(("line", "consignment", "document")), ["price"],
                                      generator.choice(("atLeast", "over", "upTo", "below")),
                                      generator.choice(("0", "10", "100")))]
            if generator.random() < 0.4:
                per = generator.choice(("line", "consignment", "document")) if (own or level) == "rate" else "line"
                low, high = sorted(generator.sample((0, 1, 2, 5, 10, 25), 2))
                which = generator.choice(("min", "max", "both"))
                if which != "max":
                    extra["min"] = bound(str(low), per)
                if which != "min":
                    extra["max"] = bound(str(high), per)
        levies.append(rated(identifier, random_rate(generator, currencies, 1, inclusive), base, **extra))
        names.append(identifier)
    together = {one["id"] for one in levies if one.get("rounding", {"level": level})["level"] == "document"}
    for one in levies:
        if "base" in one:
            one["base"] = [n for n in one["base"] if n not in together] or ["price"]
    sign = generator.choice((1, -1))
    lines = []
    for index in range(generator.randint(1, 5)):
        currency = generator.choice(("USD", "JPY", "EUR")) if foreign and generator.random() < 0.2 else "EUR"
        scale = EXPONENT[currency]
        units = generator.choice((0, 1, 10, 100, 1000)) * 10**scale + generator.choice((0, 1, generator.randint(0, 5000)))
        digits = str(units).rjust(scale + 1, "0")
        if scale:
            digits = f"{digits[:-scale]}.{digits[-scale:]}"
        quantity = {
            unit: ("-" if sign < 0 else "") + generator.choice(("0", "1", "2.5", "0.333", "10", "1234.5678"))
            for unit in ("kg", "l")
        }
        named = [one["id"] for one in levies if generator.random() < 0.85]
        lines.append(goods(str(index), named, ("-" if sign < 0 and units else "") + digits, quantity, currency,
                           generator.choice(("p", "q"))))
    rates = [fx("USD", "EUR", "0.92"), fx("JPY", "EUR", "0.0063")]
    document = with_rates(rates, *lines) if foreign else doc(*lines)
    return (
        f"random rates {number}",
        rule(levies, "inclusive" if inclusive else "exclusive", level=level, mode=generator.choice(MODES[:5])),
        document,
    )


def main():
    rules = [
        {"description": description, "rule": data, "result": attempt(lambda d: (read_rule(d), "ok")[1], data)}
        for description, data in rule_rows()
    ]
    generator = random.Random(SEED)
    cases = assess_rows() + [random_row(generator, number) for number in range(250)]
    cases += condition_rows() + bound_rows() + foreign_rows()
    cases += [random_full_row(generator, number) for number in range(400)]
    cases += kind_rows() + [random_kind_row(generator, number) for number in range(400)]
    assessed = [
        {"description": description, "rule": data, "document": document, "result": attempt(assess, data, document)}
        for description, data, document in cases
    ]
    texts = {}
    for name, description, operation, rows in (
        ("rule", "What levyRule accepts and refuses.", "levies.levyRule", rules),
        ("assess", "Levies on documents: every rate kind, levels of rounding, conditions, bounds and foreign amounts.", "levies.assess", assessed),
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
