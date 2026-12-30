"""Independent MT940 vector model, from the reader's bounded profile (ducat-523.19).

This is not a translation of the TypeScript reader, which walks lines and takes tags one by one. Here
each message is cut out of the text whole, its tags are matched as one regular expression over the
tag sequence, datetime.date does the calendar and Decimal the amounts. The profile was chosen for
ducat: the standard's text was not read. Every message here is made up for these vectors.
"""

import datetime
from decimal import Decimal, localcontext
import re

EXPONENT = {"EUR": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
# the tags in the one order they may stand in, each written "name;"
ORDER = re.compile(
    r"20;(21;)?25;28C;(60F|60M);(61;(86;)?)*(62F|62M);(64;)?(65;)*(86;)?"
)
BALANCE = re.compile(r"([CD])([0-9]{6})([A-Z]{3})([^\n]*)")
ENTRY = re.compile(
    r"([0-9]{6})([0-9]{4})?(RC|RD|C|D)([A-Z])?([0-9][^A-Z\n]*)[SNF][A-Z0-9]{3}([^\n]*)"
)


class Problem(Exception):
    def __init__(self, kind):
        self.kind = kind


def refuse(kind="syntax"):
    raise Problem(kind)


def blank(value):
    return value.strip(" \t") == ""


def full_date(digits):
    try:
        return datetime.date(2000 + int(digits[:2]), int(digits[2:4]), int(digits[4:]))
    except ValueError:
        refuse()


def entry_date(digits, valued):
    candidates = []
    for year in (valued.year - 1, valued.year, valued.year + 1):
        try:
            day = datetime.date(year, int(digits[:2]), int(digits[2:]))
        except ValueError:
            continue
        candidates.append((abs((day - valued).days), day))
    candidates.sort()
    if not candidates or candidates[0][0] > 183:
        refuse()
    if len(candidates) > 1 and candidates[1][0] == candidates[0][0]:
        refuse()
    return candidates[0][1]


def money_value(written, currency, debit):
    if len(written) > 15 or not re.fullmatch(r"[0-9]+,[0-9]*", written):
        refuse()
    with localcontext() as context:
        context.prec = 40
        value = Decimal(written.replace(",", "."))
        places = max(0, -value.normalize().as_tuple().exponent)
        text = format(value, f".{max(EXPONENT[currency], places)}f")
    if debit and not value.is_zero():
        text = "-" + text
    return {"amount": text, "currency": currency}


def balance(value, expected=None):
    found = BALANCE.fullmatch(value)
    if not found:
        refuse()
    mark, day, currency, written = found.groups()
    if expected is not None and currency != expected:
        refuse()
    day = full_date(day)
    if currency not in EXPONENT:
        refuse("range")
    return {"amount": money_value(written, currency, mark == "D"), "date": day.isoformat()}, currency


def entry(value, narrative, currency):
    found = ENTRY.fullmatch(value)
    if not found:
        refuse()
    valued, booked, mark, funds, written, references = found.groups()
    if funds is not None and funds != currency[-1]:
        refuse()
    reference, separator, bank = references.partition("//")
    if blank(reference) or (separator and blank(bank)):
        refuse()
    valued = full_date(valued)
    result = {
        # money going out of the account: a debit, or a credit taken back
        "amount": money_value(written, currency, mark in ("D", "RC")),
        "valued": valued.isoformat(),
        "status": "booked",
        "reversal": mark.startswith("R"),
        "reference": reference,
        "details": [],
    }
    if booked is not None:
        result["booked"] = entry_date(booked, valued).isoformat()
    if separator:
        result["bankReference"] = bank
    if narrative is not None and any(narrative):
        result["text"] = "\n".join(narrative)
    return result


def statement(body):
    if not body.startswith(":"):
        refuse()
    fields = []
    for chunk in re.split(r"\n(?=:)", body.removesuffix("\n")):
        found = re.fullmatch(r":([0-9]{2}[A-Z]?):(.*)", chunk, re.DOTALL)
        if not found:
            refuse()
        name, content = found.groups()
        lines = content.split("\n")
        # only a narrative goes on, and a statement line has one more line that says something
        if name != "86" and len(lines) > 1 and not (name == "61" and len(lines) == 2 and not blank(lines[1])):
            refuse()
        fields.append((name, lines))
    if not ORDER.fullmatch("".join(name + ";" for name, _ in fields)):
        refuse()

    first = {name: lines[0] for name, lines in fields}
    for name in ("20", "21", "25"):
        if name in first and blank(first[name]):
            refuse()
    if not re.fullmatch(r"[0-9]{1,5}(/[0-9]{1,5})?", first["28C"]):
        refuse()

    balances, entries, currency = [], [], None
    for index, (name, lines) in enumerate(fields):
        if name in ("60F", "60M", "62F", "62M"):
            read, currency = balance(lines[0], currency)
            read = {"code": "OPBD" if name.startswith("60") else "CLBD", **read}
            if name.endswith("M"):
                read["subtype"] = "INTM"
            balances.append(read)
        elif name in ("64", "65"):
            balances.append({"proprietary": name, **balance(lines[0], currency)[0]})
        elif name == "61":
            after = fields[index + 1]
            entries.append(entry(lines[0], after[1] if after[0] == "86" else None, currency))
    return {"id": first["20"], "account": {"other": first["25"]}, "balances": balances, "entries": entries}


def block(line, start, name):
    """The end of the brace-balanced block `{name:...}` at `start`."""
    if not line.startswith("{" + name + ":", start):
        refuse()
    depth = 0
    for match in re.compile(r"[{}]").finditer(line, start):
        depth += 1 if match.group() == "{" else -1
        if depth == 0:
            return match.end()
    refuse()


def header(line):
    second = block(line, 0, "1")
    end = block(line, second, "2")
    if line[second + 3 : second + 7] not in ("I940", "O940"):
        refuse()
    if line.startswith("{3:", end):
        end = block(line, end, "3")
    if line[end:] != "{4:":
        refuse()


def read_statements(text):
    if not isinstance(text, str):
        refuse("type")
    text = text.removeprefix("\ufeff").replace("\r\n", "\n")
    if "\r" in text:
        refuse()
    if text and not text.endswith("\n"):
        text += "\n"
    results = []
    while text:
        line, _, rest = text.partition("\n")
        if blank(line):
            text = rest
            continue
        wrapped = line.startswith("{1:")
        if wrapped:
            header(line)
            text = rest
        elif not line.startswith(":20:"):
            refuse()
        # everything up to the first line that starts with a hyphen
        found = re.match(r"((?:(?!-)[^\n]*\n)*)(-[^\n]*)\n", text)
        if not found:
            refuse()
        body, terminator = found.groups()
        if wrapped:
            if terminator != "-}":
                if not terminator.startswith("-}") or block(terminator, 2, "5") != len(terminator):
                    refuse()
        elif terminator != "-":
            refuse()
        results.append(statement(body))
        text = text[found.end() :]
    if not results:
        refuse()
    return results


def message(number, *body, head=None, tail=None):
    head = [f":20:EXAMPLE-{number}", ":25:EXAMPLE-ACCOUNT", ":28C:7/1", ":60F:C261230EUR100,00"] if head is None else head
    tail = [":62F:C261231EUR100,00"] if tail is None else tail
    return "\n".join([*head, *body, *tail, "-"]) + "\n"


def wrapped(number, *body, header_line="{1:F01EXAMPLE}{2:I940EXAMPLE}{4:", trailer=""):
    return header_line + "\n" + message(number, *body)[:-2] + "-}" + trailer + "\n"


ROW = ":61:2612301231C25,00NTRFREF-1//BANK-1"


def mt940_rows():
    rows = []

    def add(description, text, expected=None):
        try:
            result = {"statements": read_statements(text)}
        except Problem as error:
            result = {"error": error.kind}
        if expected is None and "error" in result:
            raise RuntimeError(f"refused vector {description}: {result}")
        if expected is not None and result != {"error": expected}:
            raise RuntimeError(f"vector {description}: {result}, expected {expected}")
        rows.append({"description": description, "text": text, "result": result})

    # Accepts: one or more for each rule.
    def accept(description, build):
        add(description, build(1000 + len(rows)))

    accept("a message without entries", lambda n: message(n))
    accept("one entry with both dates and both references", lambda n: message(n, ROW))
    accept("identifiers kept verbatim, related reference left out", lambda n: message(n, head=[f":20: id {n} ", ":21:RELATED", ":25: acc/1 ", ":28C:12345/54321", ":60F:C261230EUR0,"]))
    accept("statement number without a sequence", lambda n: message(n).replace(":28C:7/1", ":28C:1"))
    accept("intermediate balances", lambda n: message(n, head=[f":20:{n}", ":25:EXAMPLE", ":28C:1/2", ":60M:D261230EUR50,00"], tail=[":62M:C261231EUR999,00"]))
    accept("available and forward balances and statement narrative", lambda n: message(n, tail=[":62F:D261231EUR1,", ":64:D261231EUR2,", ":65:C270101EUR3,", ":65:D270102EUR4,", ":86:about the statement", "more"]))
    accept("statement narrative without available balances", lambda n: message(n, ROW, tail=[":62F:C261231EUR1,", ":86:", ""]))
    for mark in ("C", "D", "RC", "RD"):
        accept(f"mark {mark}", lambda n, mark=mark: message(n, f":61:261230{mark}20,50NTRFa"))
        accept(f"mark {mark} with funds code", lambda n, mark=mark: message(n, f":61:261230{mark}R20,50NTRFa"))
    accept("zero debits and reversals are never negative zero", lambda n: message(n, ":61:261230D0,NTRFa", ":61:261230RC0,00NTRFb", head=[f":20:{n}", ":25:EXAMPLE", ":28C:1", ":60F:D261230EUR0,"], tail=[":62F:D261231EUR0,00"]))
    for currency, written in (("EUR", "1,"), ("EUR", "000001,5000"), ("EUR", "1,23456"), ("EUR", "0,0000000000001"), ("EUR", "99999999999999,"), ("EUR", "99999,999999999"), ("JPY", "100,"), ("JPY", "100,50"), ("KWD", "1,2345"), ("CLF", "0,00001"), ("USD", "12,3")):
        accept(f"amount {written} {currency}", lambda n, c=currency, w=written: message(n, f":61:261230C{w}NTRFa").replace("EUR", c))
    for code in ("S000", "NTRF", "FABC"):
        accept(f"type code {code}", lambda n, code=code: message(n, f":61:261230C1,00{code}ref"))
    accept("no entry date", lambda n: message(n, ":61:261230C1,00NTRFa"))
    accept("references split at the first double slash and not cut", lambda n: message(n, f":61:261230C1,00NTRF {'r' * 60}/x//b//c {'y' * 60} "))
    accept("sentinel references", lambda n: message(n, ":61:261230C1,00NTRFNONREF//NOTPROVIDED"))
    accept("line separator characters are ordinary text", lambda n: message(n, ":61:261230C1,00NTRFa\u2028b//c\u2029d"))
    accept("equal rows are separate entries", lambda n: message(n, ROW, ROW))
    accept("one supplementary line, left out", lambda n: message(n, ROW, "supplementary"))
    accept("supplementary line before narrative", lambda n: message(n, ROW, "supplementary", ":86:text"))
    accept("narrative lines and spaces", lambda n: message(n, ROW, ":86: first ", "", "  {third}  "))
    accept("narrative of spaces is kept", lambda n: message(n, ROW, ":86:", "", " "))
    accept("empty narrative is left out", lambda n: message(n, ROW, ":86:", ""))
    accept("a tag shaped narrative line is a tag", lambda n: message(n, ROW, ":86:see", ":61:261230C2,00NTRFb"))
    for valued, booked in (("261231", "0102"), ("270102", "1231"), ("280301", "0229"), ("280229", "0229"), ("991231", "0101"), ("000101", "1231"), ("280830", "0229"), ("270831", "0302"), ("261230", "0701"), ("261230", "0630")):
        accept(f"entry date {booked} of value date {valued}", lambda n, v=valued, b=booked: message(n, f":61:{v}{b}C1,00NTRFa"))
    accept("leap day in 2000", lambda n: message(n, ":61:000229C1,00NTRFa"))
    accept("byte order mark", lambda n: "\ufeff" + message(n, ROW))
    accept("CRLF", lambda n: message(n, ROW, ":86:a", "b").replace("\n", "\r\n"))
    accept("no final line ending", lambda n: message(n)[:-1])
    accept("several messages with blank lines", lambda n: "\n \t\n" + message(n) + "\n\t\n" + message(n + 1, ROW) + message(n + 2) + "\n \n")
    accept("wrapper", lambda n: wrapped(n, ROW))
    accept("wrapper with block 3, outgoing and trailer", lambda n: wrapped(n, header_line="{1:x}{2:O940y}{3:{108:EXAMPLE}}{4:", trailer="{5:{CHK:EXAMPLE}{TNG:}}"))
    accept("wrapper with CRLF and empty trailer", lambda n: wrapped(n, ROW, trailer="{5:}").replace("\n", "\r\n"))
    accept("wrapped and bare messages together", lambda n: wrapped(n) + message(n + 1) + "\n" + wrapped(n + 2, trailer="{5:x}"))

    # Refusals: each changes one thing in a distinct accepted text.
    def sub(old, new, count=1):
        return lambda s: s.replace(old, new, count)

    defects = [
        ("no terminator", lambda s: s[:-2], "syntax"),
        ("space after the terminator", sub("\n-\n", "\n- \n"), "syntax"),
        ("wrapper terminator on a bare message", sub("\n-\n", "\n-}\n"), "syntax"),
        ("dollar separator", lambda s: s + "$\n" + s, "syntax"),
        ("junk before", lambda s: "junk\n" + s, "syntax"),
        ("junk after", lambda s: s + "junk\n", "syntax"),
        ("indented first tag", lambda s: " " + s, "syntax"),
        ("trailing partial message", lambda s: s + ":20:EXAMPLE\n", "syntax"),
        ("bare carriage return", sub("\n", "\r"), "syntax"),
        ("second byte order mark", lambda s: "\ufeff\ufeff" + s, "syntax"),
        ("fault in a later message", lambda s: s + s.replace(":28C:7/1", ":28C:x"), "syntax"),
        ("unknown currency in a later message", lambda s: s + s.replace("EUR", "ZZZ"), "range"),
        ("empty text", lambda s: "", "syntax"),
        ("only blank lines", lambda s: " \n\n", "syntax"),
        ("missing :20:", lambda s: s.split("\n", 1)[1], "syntax"),
        ("blank :20:", lambda s: re.sub(r":20:[^\n]*", ":20: \t", s), "syntax"),
        ("blank :21:", sub(":25:", ":21:\n:25:"), "syntax"),
        ("duplicate :20:", sub(":25:", ":20:x\n:25:"), "syntax"),
        ("missing :25:", sub(":25:EXAMPLE-ACCOUNT\n", ""), "syntax"),
        ("blank :25:", sub(":25:EXAMPLE-ACCOUNT", ":25: "), "syntax"),
        (":25P:", sub(":25:", ":25P:"), "syntax"),
        ("missing :28C:", sub(":28C:7/1\n", ""), "syntax"),
        ("legacy :28:", sub(":28C:", ":28:"), "syntax"),
        ("long statement number", sub(":28C:7/1", ":28C:123456"), "syntax"),
        ("empty sequence", sub(":28C:7/1", ":28C:7/"), "syntax"),
        ("long sequence", sub(":28C:7/1", ":28C:7/123456"), "syntax"),
        ("missing opening balance", sub(":60F:C261230EUR100,00\n", ""), "syntax"),
        ("missing closing balance", sub(":62F:C261231EUR100,00\n", ""), "syntax"),
        ("two opening balances", sub(":61:", ":60M:C261230EUR1,\n:61:"), "syntax"),
        ("two closing balances", sub("\n-\n", "\n:62M:C261231EUR1,\n-\n"), "syntax"),
        ("two available balances", sub("\n-\n", "\n:64:C261231EUR1,\n:64:C261231EUR1,\n-\n"), "syntax"),
        ("forward before available", sub("\n-\n", "\n:65:C261231EUR1,\n:64:C261231EUR1,\n-\n"), "syntax"),
        ("balance after statement narrative", sub("\n-\n", "\n:86:a\n:65:C261231EUR1,\n-\n"), "syntax"),
        ("MT942 floor limit", sub(":60F:", ":34F:EUR0,\n:60F:"), "syntax"),
        ("unknown tag at the end", sub("\n-\n", "\n:90D:1EUR1,\n-\n"), "syntax"),
        ("invalid tag", sub(":25:", ":2X:"), "syntax"),
        ("column one colon in narrative", sub(":62F:", ":86:a\n:b\n:62F:"), "syntax"),
        ("column one hyphen in narrative", sub(":62F:", ":86:a\n-b\n:62F:"), "syntax"),
        ("two narratives for one entry", sub(":62F:", ":86:a\n:86:b\n:62F:"), "syntax"),
        ("narrative before any entry", sub(":61:", ":86:a\n:61:"), "syntax"),
        ("two supplementary lines", sub(":62F:", "one\ntwo\n:62F:"), "syntax"),
        ("blank supplementary line", sub(":62F:", " \t\n:62F:"), "syntax"),
        ("continued identifier", sub(":25:", "more\n:25:"), "syntax"),
        ("balance mark", sub(":60F:C", ":60F:R"), "syntax"),
        ("balance date", sub("261230EUR", "260229EUR"), "syntax"),
        ("lowercase currency", sub("261230EUR", "261230eur"), "syntax"),
        ("unknown currency", lambda s: s.replace("EUR", "ZZZ"), "range"),
        ("currencies differ", sub("261231EUR", "261231USD"), "syntax"),
        ("available currency differs", sub("\n-\n", "\n:64:C261231USD1,\n-\n"), "syntax"),
        ("balance amount with a dot", sub("EUR100,00", "EUR100.00"), "syntax"),
        ("balance amount without a comma", sub("EUR100,00", "EUR100"), "syntax"),
    ]
    for written in ("1", ",5", "1.00", "1.000,00", "1,0,0", "+1,00", "-1,00", "1 ,00", "1,00 ", "1e2,", "999999999999999,", "1,00000000000000"):
        defects.append((f"entry amount {written!r}", sub("C25,00N", f"C{written}N"), "syntax"))
    for description, old, new in (
        ("unknown mark", "1231C", "1231E"),
        ("expected booking mark", "1231C", "1231EC"),
        ("two funds letters", "1231C", "1231CRR"),
        ("wrong funds letter", "1231C", "1231CD"),
        ("three digit entry date", "2612301231C", "261230123C"),
        ("type code letter", "NTRF", "XTRF"),
        ("short type code", "NTRFREF-1//BANK-1", "NTR"),
        ("missing reference", "REF-1//", "//"),
        ("blank reference", "REF-1//", "  //"),
        ("blank bank reference", "//BANK-1", "// "),
        ("impossible value date", ":61:261230", ":61:260431"),
        ("impossible entry date", "2612301231", "2612301301"),
        ("tied entry date", "2612301231", "2708310301"),
        ("leap entry date out of reach", "2612301231", "2703010229"),
        ("no leap entry date", "2612301231", "2808310229"),
    ):
        defects.append((description, sub(old, new), "syntax"))
    bare_count = len(defects)
    # these change a wrapped text
    defects += [
        ("MT942 wrapper", sub("I940", "I942"), "syntax"),
        ("no direction in block 2", sub("I940", "940"), "syntax"),
        ("missing block 1", sub("{1:F01EXAMPLE}", ""), "syntax"),
        ("missing block 2", sub("{2:I940EXAMPLE}", ""), "syntax"),
        ("unbalanced block 1", sub("{1:F01EXAMPLE}", "{1:F01EXAMPLE"), "syntax"),
        ("unbalanced block 3", sub("{4:", "{3:{4:"), "syntax"),
        ("text on the block 4 line", sub("{4:", "{4::20:x"), "syntax"),
        ("missing block 4", sub("{4:", ""), "syntax"),
        ("bare terminator in a wrapper", sub("-}", "-"), "syntax"),
        ("space after the wrapper", sub("-}", "-} "), "syntax"),
        ("unclosed trailer", sub("-}", "-}{5:"), "syntax"),
        ("extra trailer brace", sub("-}", "-}{5:}}"), "syntax"),
        ("unknown trailer block", sub("-}", "-}{6:}"), "syntax"),
        ("trailer on the next line", sub("-}", "-}\n{5:}"), "syntax"),
    ]
    for index, (description, change, kind) in enumerate(defects):
        original = message(index, ROW) if index < bare_count else wrapped(index, ROW)
        changed = change(original)
        if changed == original:
            raise RuntimeError(f"vector mutation did not apply: {description}")
        add(f"without fault: {description}", original)
        add(description, changed, kind)
    add("without fault: non-string input", message(90000))
    add("non-string input", None, "type")
    return rows
