"""Independent OFX vector model, from the reader's bounded profile (ducat-523.20).

This is not a translation of the TypeScript reader. Expat reads the XML documents and their
processing instructions; an SGML body is cut into a token list and paired up; data that carries a
statement is admitted by its full path; datetime does the calendar and clock and Decimal the amounts.
The profile was chosen for ducat: no OFX specification text was read. Every document here is made up.
"""

import copy
import datetime
from decimal import Decimal, localcontext
import re
from xml.parsers import expat

EXPONENT = {"EUR": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
SPACE = " \t\r\n"
REFUSED = {"BANKTRANLISTP", "STMTTRNP", "CORRECTFITID", "CORRECTACTION", "CURRENCY", "ORIGCURRENCY"}
PLACED = set()
ALLOWED = {("OFX", "SIGNONMSGSRSV1", "SONRS", "STATUS")}
for _set, _wrapper, _body, _account in (
    ("BANKMSGSRSV1", "STMTTRNRS", "STMTRS", "BANKACCTFROM"),
    ("CREDITCARDMSGSRSV1", "CCSTMTTRNRS", "CCSTMTRS", "CCACCTFROM"),
):
    _response = ("OFX", _set, _wrapper)
    _statement = (*_response, _body)
    _list = (*_statement, "BANKTRANLIST")
    for _path in (
        _response,
        (*_response, "STATUS"),
        _statement,
        (*_statement, "CURDEF"),
        (*_statement, _account),
        _list,
        (*_list, "STMTTRN"),
        (*_list, "STMTTRN", "TRNAMT"),
        (*_statement, "LEDGERBAL"),
        (*_statement, "AVAILBAL"),
        (*_statement, "LEDGERBAL", "BALAMT"),
        (*_statement, "AVAILBAL", "BALAMT"),
    ):
        ALLOWED.add(_path)
        PLACED.add(_path[-1])


class Problem(Exception):
    def __init__(self, kind):
        self.kind = kind


def refuse(kind="syntax"):
    raise Problem(kind)


class Node:
    def __init__(self, name):
        self.name = name
        self.children = []
        self.text = ""


# The model's two readers.


def read_xml(text):
    parser = expat.ParserCreate(namespace_separator=" ")
    parser.buffer_text = True
    open_nodes, roots, instructions = [], [], []

    def start(name, attributes):
        if " " in name or any(" " in key for key in attributes):
            refuse()
        node = Node(name)
        (open_nodes[-1].children if open_nodes else roots).append(node)
        open_nodes.append(node)

    def characters(data):
        if open_nodes:
            open_nodes[-1].text += data

    def instruction(target, data):
        if target == "OFX" and not roots:
            instructions.append(data)

    def forbidden(*_):
        refuse()

    parser.StartElementHandler = start
    parser.EndElementHandler = lambda _name: open_nodes.pop()
    parser.CharacterDataHandler = characters
    parser.ProcessingInstructionHandler = instruction
    parser.StartDoctypeDeclHandler = forbidden
    parser.StartNamespaceDeclHandler = forbidden
    try:
        parser.Parse(text.encode("utf-8"), True)
    except expat.ExpatError:
        refuse()
    if len(instructions) > 1:
        refuse()
    for data in instructions:
        one = r"""([A-Z]+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)')"""
        if not re.fullmatch(rf"(?:{one}(?:[ \t\r\n]+|$))*", data):
            refuse()
        pairs = [(key, double or single) for key, double, single in re.findall(one, data)]
        values = dict(pairs)
        if len(values) != len(pairs) or values.get("OFXHEADER") != "200":
            refuse()
        if not re.fullmatch(r"2[0-9][0-9]", values.get("VERSION", "")):
            refuse()
        if any(values.get(key, "NONE") != "NONE" for key in ("SECURITY", "COMPRESSION")):
            refuse()
    return roots[0]


def read_sgml(text):
    head, separator, body = re.sub(r"\r\n", "\n", text).partition("\n\n")
    if not separator:
        refuse()
    values = {}
    for line in head.split("\n"):
        found = re.fullmatch(r"([A-Za-z][A-Za-z0-9._-]*):([ -~]*)", line)
        if not found or found[1] in values:
            refuse()
        values[found[1]] = found[2]
    for key, wanted in (("OFXHEADER", "100"), ("DATA", "OFXSGML"), ("VERSION", "1[0-9][0-9]"), ("SECURITY", "NONE"), ("COMPRESSION", "NONE")):
        if not re.fullmatch(wanted, values.get(key, "")):
            refuse()

    # [kind, name or text]: "open", "close" or "text", with blank text dropped
    tokens = []
    for index, piece in enumerate(re.split(r"(</?[A-Z][A-Z0-9._]*>)", body)):
        if index % 2:
            tokens.append(["close" if piece[1] == "/" else "open", piece.strip("</>")])
        elif piece.strip(SPACE):
            if "<" in piece:
                refuse()
            value = piece.strip(SPACE).replace("\r", "\n")
            entities = {"&amp;": "&", "&lt;": "<", "&gt;": ">"}
            tokens.append(["text", re.sub(r"&(?:amp|lt|gt);", lambda m: entities[m[0]], value)])

    open_nodes, roots, at = [], [], 0

    def peek(offset):
        return tokens[at + offset] if at + offset < len(tokens) else [None, None]

    while at < len(tokens):
        kind, value = tokens[at]
        if kind == "text":
            refuse()
        if kind == "close":
            if not open_nodes or open_nodes.pop().name != value:
                refuse()
            at += 1
            continue
        if roots and not open_nodes:
            refuse()
        node = Node(value)
        (open_nodes[-1].children if open_nodes else roots).append(node)
        following, argument = peek(1)
        if following == "text":
            if not open_nodes:
                refuse()
            node.text = argument
            at += 3 if peek(2) == ["close", value] else 2
        elif following == "open":
            open_nodes.append(node)
            at += 1
        elif following == "close" and argument == value:
            at += 2
        else:
            refuse()
    if open_nodes or not roots:
        refuse()
    return roots[0]


# The model's reading of the tree.


def among(node, name, required=True):
    found = [child for child in node.children if child.name == name]
    if len(found) > 1 or (required and not found):
        refuse()
    return found[0] if found else None


def value_of(node):
    if node.children:
        refuse()
    return node.text.strip(SPACE)


def field(node, name):
    return value_of(among(node, name)) or refuse()


def status(node):
    found = among(node, "STATUS")
    if field(found, "CODE") != "0":
        refuse()
    severity = among(found, "SEVERITY", False)
    if severity is not None and value_of(severity) not in ("INFO", "WARN"):
        refuse()


def day(written):
    found = re.fullmatch(
        r"([0-9]{8})([0-9]{6}(?:\.[0-9]{1,3})?)?(?:\[[+-]?([0-9]+(?:\.[0-9]{1,2})?)(?::[A-Za-z0-9_+-]+)?\])?",
        written,
    )
    if not found:
        refuse()
    digits, clock, offset = found.groups()
    try:
        date = datetime.date(int(digits[:4]), int(digits[4:6]), int(digits[6:]))
        if clock:
            datetime.time(int(clock[:2]), int(clock[2:4]), int(clock[4:6]))
    except ValueError:
        refuse()
    if offset and Decimal(offset) > 14:
        refuse()
    return date.isoformat()


def money_value(written, currency):
    if not re.fullmatch(r"[+-]?[0-9]+(?:\.[0-9]+)?", written):
        refuse()
    with localcontext() as context:
        context.prec = len(written) + 8
        value = Decimal(written)
        places = max(0, -value.copy_abs().normalize().as_tuple().exponent)
        units = int(value.copy_abs().scaleb(places))
        if places > 5 or (units and len(str(units)) > 18):
            refuse()
        context.prec = 60
        shown = format(value.copy_abs(), f".{max(EXPONENT[currency], places)}f")
    if written.startswith("-") and units:
        shown = "-" + shown
    return {"amount": shown, "currency": currency}


def row(node, currency):
    kind = field(node, "TRNTYPE")
    if not re.fullmatch(r"[A-Z]+", kind) or kind == "HOLD":
        refuse()
    result = {
        "amount": money_value(field(node, "TRNAMT"), currency),
        "booked": day(field(node, "DTPOSTED")),
        "status": "booked",
        "reversal": False,
        "reference": field(node, "FITID"),
        "details": [],
    }
    name, payee, memo = (among(node, tag, False) for tag in ("NAME", "PAYEE", "MEMO"))
    if name is not None and payee is not None:
        refuse()
    words = [
        field(payee, "NAME") if payee is not None else value_of(name) if name is not None else "",
        value_of(memo) if memo is not None else "",
    ]
    if any(words):
        result["text"] = "\n".join(word for word in words if word)
    return result


def statement(response, card):
    identifier = field(response, "TRNUID")
    status(response)
    body = among(response, "CCSTMTRS" if card else "STMTRS")
    currency = field(body, "CURDEF")
    if not re.fullmatch(r"[A-Z]{3}", currency):
        refuse()
    if currency not in EXPONENT:
        refuse("range")
    account = field(among(body, "CCACCTFROM" if card else "BANKACCTFROM"), "ACCTID")
    transactions = among(body, "BANKTRANLIST")
    day(field(transactions, "DTSTART"))
    day(field(transactions, "DTEND"))
    entries = [row(child, currency) for child in transactions.children if child.name == "STMTTRN"]
    balances = []
    for child in body.children:
        if child.name in ("LEDGERBAL", "AVAILBAL"):
            among(body, child.name)
            balances.append(
                {
                    "proprietary": child.name,
                    "amount": money_value(field(child, "BALAMT"), currency),
                    "date": day(field(child, "DTASOF")),
                }
            )
    return {"id": identifier, "account": {"other": account, "currency": currency}, "balances": balances, "entries": entries}


def check_tree(root):
    pending = [(root, (root.name,))]
    while pending:
        node, path = pending.pop()
        if node.name in REFUSED or (node.name in PLACED and path not in ALLOWED):
            refuse()
        if node.children and node.text.strip(SPACE):
            refuse()
        pending.extend((child, (*path, child.name)) for child in node.children)


def read_statements(text):
    if not isinstance(text, str):
        refuse("type")
    bare = text.removeprefix("\ufeff")
    root = read_sgml(bare) if bare.startswith("OFXHEADER:") else read_xml(text)
    if root.name != "OFX":
        refuse()
    seen, results = set(), []
    for message_set in root.children:
        if message_set.name in seen:
            refuse()
        seen.add(message_set.name)
        if message_set.name == "SIGNONMSGSRSV1":
            if len(message_set.children) != 1:
                refuse()
            status(among(message_set, "SONRS"))
            continue
        if message_set.name not in ("BANKMSGSRSV1", "CREDITCARDMSGSRSV1"):
            refuse()
        card = message_set.name == "CREDITCARDMSGSRSV1"
        for response in message_set.children:
            if response.name != ("CCSTMTTRNRS" if card else "STMTTRNRS"):
                refuse()
            results.append(statement(response, card))
    if "SIGNONMSGSRSV1" not in seen or not results:
        refuse()
    check_tree(root)
    return results


# The made-up documents. A tree is [name, value], the value a string or a list of trees.

HEADERS = ["OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "SECURITY:NONE", "COMPRESSION:NONE"]
INSTRUCTION = '<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE"?>'
DIALECTS = ("sgml", "closed", "xml")


def body_of(tree, omit):
    name, value = tree
    if isinstance(value, list):
        return f"<{name}>\n{''.join(body_of(child, omit) for child in value)}</{name}>\n"
    escaped = value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    end = "" if omit and value.strip(SPACE) else f"</{name}>"
    return f"<{name}>{escaped}{end}\n"


def render(tree, dialect):
    if dialect == "xml":
        return f'<?xml version="1.0"?>\n{INSTRUCTION}\n{body_of(tree, False)}'
    headers = "\n".join(HEADERS) + "\n\n"
    return headers + body_of(tree, dialect == "sgml")


def status_of(code="0", severity="INFO"):
    return ["STATUS", [["CODE", code], ["SEVERITY", severity]]]


def transaction(amount="-12.50", *extra, posted="20261230"):
    return ["STMTTRN", [["TRNTYPE", "DEBIT"], ["DTPOSTED", posted], ["TRNAMT", amount], ["FITID", "ROW-1"], *extra]]


def balance_of(name, amount="100.00", date="20261231"):
    return [name, [["BALAMT", amount], ["DTASOF", date]]]


def response_of(number, rows=None, card=False, currency="EUR", balances=None):
    rows = [transaction()] if rows is None else rows
    balances = [balance_of("LEDGERBAL"), balance_of("AVAILBAL", "90.00")] if balances is None else balances
    return [
        "CCSTMTTRNRS" if card else "STMTTRNRS",
        [
            ["TRNUID", f"UID-{number}"],
            status_of(),
            [
                "CCSTMTRS" if card else "STMTRS",
                [
                    ["CURDEF", currency],
                    ["CCACCTFROM" if card else "BANKACCTFROM", [["ACCTID", "EXAMPLE-ACCOUNT"]]],
                    ["BANKTRANLIST", [["DTSTART", "20261201"], ["DTEND", "20261231"], *rows]],
                    *balances,
                ],
            ],
        ],
    ]


def sign_on():
    return ["SIGNONMSGSRSV1", [["SONRS", [status_of(), ["DTSERVER", "20261231"]]]]]


def bank(*responses):
    return ["BANKMSGSRSV1", list(responses)]


def cards(*responses):
    return ["CREDITCARDMSGSRSV1", list(responses)]


def ofx(*sets):
    return ["OFX", [sign_on(), *sets]]


def document(number, **options):
    return ofx((cards if options.get("card") else bank)(response_of(number, **options)))


def find(tree, name, nth=0):
    """The nth node of that name and the list that holds it, in document order."""
    pending, seen = [(tree, None)], 0
    while pending:
        node, holder = pending.pop()
        if node[0] == name:
            if seen == nth:
                return node, holder
            seen += 1
        if isinstance(node[1], list):
            pending.extend((child, node[1]) for child in reversed(node[1]))
    raise RuntimeError(f"no {name} {nth}")


def setting(name, value, nth=0):
    def change(tree):
        find(tree, name, nth)[0][1] = value

    return change


def removing(name, nth=0):
    def change(tree):
        node, holder = find(tree, name, nth)
        del holder[next(i for i, child in enumerate(holder) if child is node)]

    return change


def doubling(name, nth=0):
    def change(tree):
        node, holder = find(tree, name, nth)
        holder.append(copy.deepcopy(node))

    return change


def adding(name, *nodes, nth=0):
    def change(tree):
        find(tree, name, nth)[0][1].extend(copy.deepcopy(list(nodes)))

    return change


def renaming(name, new, nth=0):
    def change(tree):
        find(tree, name, nth)[0][0] = new

    return change


def ofx_rows():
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
        return result

    # Accepts: each tree in the three dialects, which must give one result.
    def accept(description, tree):
        results = [add(f"{description} ({dialect})", render(tree, dialect)) for dialect in DIALECTS]
        if results[0] != results[1] or results[0] != results[2]:
            raise RuntimeError(f"dialects differ: {description}")

    n = 100
    accept("one bank statement", document(n))
    accept("one card statement, signs as written", document(n + 1, card=True, rows=[transaction("-20.00"), transaction("5.00")]))
    accept("empty transaction list and no balances", document(n + 2, rows=[], balances=[]))
    accept("balances in file order", document(n + 3, balances=[balance_of("AVAILBAL", "-0.00"), balance_of("LEDGERBAL", "-7")]))
    accept("card before bank, several accounts", ofx(cards(response_of(1, card=True), response_of(2, card=True)), bank(response_of(3), response_of(3, currency="USD"))))
    accept("equal rows stay separate", document(n + 4, rows=[transaction(), transaction()]))
    accept("name and memo", document(n + 5, rows=[transaction("1", ["NAME", " A & <B> "], ["MEMO", "m  m"])]))
    accept("payee name", document(n + 6, rows=[transaction("1", ["PAYEE", [["NAME", "P"], ["CITY", "C"]]], ["MEMO", ""])]))
    accept("blank name and memo are left out", document(n + 7, rows=[transaction("1", ["NAME", " "], ["MEMO", ""])]))
    accept("identifiers kept verbatim", document("  x / y  ", rows=[transaction("1", posted="20261230")]))
    accept("unknown extensions are skipped", document(n + 8, rows=[transaction("1", ["REFNUM", "9"], ["INTU.ID", "x"], ["EXTRA_X", [["DEEP", "1"]]])]))
    for severity in ("WARN", "INFO"):
        tree = document(n + 9)
        setting("SEVERITY", severity, 1)(tree)
        accept(f"severity {severity}", tree)
    tree = document(n + 10)
    removing("SEVERITY")(tree)
    removing("SEVERITY")(tree)
    accept("status without severity", tree)

    # Amounts and dates, cycling through the dialects.
    def single(description, tree):
        add(description, render(tree, DIALECTS[len(rows) % 3]))

    for currency, written in (
        ("EUR", "12"), ("EUR", "+0.12345"), ("EUR", "1.2300000000"), ("EUR", "-000000.00"), ("EUR", "0.00001"), ("EUR", "-0.00001"),
        ("EUR", "000999999999999999999"), ("EUR", "-9999999999999.99999"), ("EUR", "1000000000000000.00"),
        ("JPY", "100"), ("JPY", "-100.50"), ("KWD", "1.2345"), ("CLF", "0.00001"), ("USD", "12.3"),
    ):
        single(f"amount {written} {currency}", document(n, currency=currency, rows=[transaction(written)], balances=[balance_of("LEDGERBAL", written)]))
    for written in (
        "20240229", "20000229", "00010101", "99991231", "20261230000000", "20261230235959", "20261230120000.1", "20261230120000.12",
        "20261230235959.999", "20261230[0]", "20261230[+14]", "20261230[-14.00:ZONE]", "20261230235959[14:A_b+1-]", "20261231235959.999[-12.75:XYZ]",
        "20270101000000[+5.5:IST]",
    ):
        single(f"date {written}", document(n, rows=[transaction(posted=written)], balances=[balance_of("LEDGERBAL", date=written)]))
    for kind in ("CREDIT", "POS", "OTHER", "HOLDX"):
        tree = document(n)
        setting("TRNTYPE", kind)(tree)
        single(f"transaction type {kind} does not change the sign", tree)

    # Framing that only one dialect has.
    base = document(200)
    text = render(base, "sgml")
    add("SGML with CRLF and a byte order mark", "\ufeff" + text.replace("\n", "\r\n"))
    add("SGML with other headers", "\n".join([*HEADERS, "ENCODING:USASCII", "CHARSET:1252", "NEWFILEUID:NONE"]) + "\n\n" + body_of(base, True))
    add("SGML headers in another order", "\n".join(["OFXHEADER:100", *reversed(HEADERS[1:])]) + "\n\n" + body_of(base, True))
    add("SGML keeps other ampersands and decodes once", text.replace("ROW-1", "&amp;lt; &quot; & &#65;"))
    add("SGML multi-line value with CRLF", text.replace("ROW-1", "a\r\nb"))
    plain = body_of(base, False)
    add("XML without declaration or instruction", plain)
    add("XML with other comments and instructions", "<!-- <?OFX bad?> -->\n<?other?>\n<?OFXX x?>\n" + plain)
    add("XML instruction without security and compression", "<?OFX VERSION='211' OFXHEADER = \"200\" ?>\n" + plain)
    add("XML instruction with both none", '<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" COMPRESSION="NONE" OLDFILEUID="NONE"?>\n' + plain)
    add("XML attributes are ignored", plain.replace("<CURDEF>", '<CURDEF a="1">'))
    add("XML CDATA and numeric references", plain.replace("ROW-1", "<![CDATA[a<b]]>&#65;"))

    # Refusals: each changes one thing in a distinct accepted text.
    def defect(description, change, kind="syntax", dialects=None, **options):
        for dialect in dialects or (DIALECTS[len(rows) // 2 % 3],):
            number = 1000 + len(rows)
            tree = ofx((cards if options.get("card") else bank)(response_of(number, **options)))
            add(f"without fault: {description} ({dialect})", render(tree, dialect))
            change(tree)
            add(f"{description} ({dialect})", render(tree, dialect), kind)

    for name in sorted(REFUSED):
        defect(f"{name} in a row", adding("STMTTRN", [name, "x"]), dialects=DIALECTS)
        defect(f"empty {name} beside the statement", adding("STMTRS", [name, ""]))
    for name in ("STMTTRNRS", "STMTRS", "BANKACCTFROM", "BANKTRANLIST", "TRNAMT", "LEDGERBAL", "AVAILBAL", "BALAMT", "STMTTRN"):
        defect(f"{name} inside an unknown aggregate", adding("STMTRS", ["WRAPPER", [[name, "1"]]]))
    defect("a row inside an unknown aggregate", adding("BANKTRANLIST", ["WRAPPER", [transaction()]]), dialects=DIALECTS)
    error = ["STATUS", [["CODE", "2000"], ["SEVERITY", "ERROR"]]]
    for place in ("STMTRS", "BANKTRANLIST", "STMTTRN"):
        defect(f"an error STATUS inside {place}", adding(place, error), dialects=DIALECTS)
    defect("an error STATUS in a skipped extension of the sign-on", adding("SONRS", ["WRAPPER", [error]]), dialects=DIALECTS)
    for place in ("STMTTRN", "STMTTRNRS"):
        defect(f"CURDEF inside {place}", adding(place, ["CURDEF", "USD"]), dialects=DIALECTS)
    defect("a card block in a bank response", renaming("BANKACCTFROM", "CCACCTFROM"))
    defect("a bank block in a card response", renaming("CCACCTFROM", "BANKACCTFROM"), card=True)
    defect("a card response in the bank set", renaming("STMTTRNRS", "CCSTMTTRNRS"))
    defect("another message set", adding("OFX", ["INVSTMTMSGSRSV1", [["X", "1"]]]))
    defect("a repeated message set", doubling("BANKMSGSRSV1"))
    defect("no sign-on", removing("SIGNONMSGSRSV1"))
    defect("two sign-on responses", doubling("SONRS"))
    defect("something beside the sign-on response", adding("SIGNONMSGSRSV1", ["X", "1"]))
    defect("no statement response", setting("BANKMSGSRSV1", []), dialects=("closed", "xml"))
    defect("another root", renaming("OFX", "OFY"))
    for name in ("SONRS", "STATUS", "CODE", "TRNUID", "STMTRS", "CURDEF", "BANKACCTFROM", "ACCTID", "BANKTRANLIST", "DTSTART", "DTEND", "TRNTYPE", "DTPOSTED", "TRNAMT", "FITID", "BALAMT", "DTASOF"):
        defect(f"missing {name}", removing(name))
    for name in ("STATUS", "CODE", "SEVERITY", "TRNUID", "STMTRS", "CURDEF", "BANKACCTFROM", "ACCTID", "BANKTRANLIST", "DTSTART", "DTEND", "TRNTYPE", "DTPOSTED", "TRNAMT", "FITID", "LEDGERBAL", "AVAILBAL", "BALAMT", "DTASOF"):
        defect(f"second {name}", doubling(name))
    for name in ("NAME", "MEMO", "PAYEE"):
        extra = [name, [["NAME", "p"]] if name == "PAYEE" else "n"]
        defect(f"second {name}", adding("STMTTRN", extra, extra))
    defect("both NAME and PAYEE", adding("STMTTRN", ["NAME", "n"], ["PAYEE", [["NAME", "p"]]]))
    defect("PAYEE without a NAME", adding("STMTTRN", ["PAYEE", [["CITY", "c"]]]))
    defect("elements in MEMO", adding("STMTTRN", ["MEMO", [["X", "y"]]]))
    for name in ("TRNUID", "ACCTID", "FITID"):
        defect(f"blank {name}", setting(name, " "))
    for where, nth in (("sign-on", 0), ("statement", 1)):
        defect(f"unsuccessful {where} status", setting("CODE", "2000", nth), dialects=DIALECTS)
        defect(f"{where} code not the literal 0", setting("CODE", "00", nth))
        defect(f"{where} severity ERROR", setting("SEVERITY", "ERROR", nth))

    def failed_second(tree):
        second = response_of("second")
        setting("CODE", "2000")(second)
        adding("BANKMSGSRSV1", second)(tree)

    defect("a later response failed", failed_second, dialects=DIALECTS)
    for written in ("1,50", "1e3", ".5", "1.", "1 000", "--1", "0.000001", "1234567890123456789", "12345678901234.56789", "1.00 EUR"):
        defect(f"amount {written!r}", setting("TRNAMT", written))
    defect("balance amount with a comma", setting("BALAMT", "1,00"))
    for written in (
        "20261232", "20260229", "19000229", "20261301", "20260001", "20260100", "00000101", "2026123", "202612301200", "20261230240000",
        "20261230236000", "20261230235960", "20261230.5", "20261230120000.", "20261230120000.1234", "20261230[14.01]", "20261230[-15]",
        "20261230[1:]", "20261230[1.234]", "20261230 120000", "2026-12-30",
    ):
        defect(f"posted {written!r}", setting("DTPOSTED", written))
    for name in ("DTSTART", "DTEND", "DTASOF"):
        defect(f"impossible {name}", setting(name, "20260431"))
    for written in ("HOLD", "debit", "DEBIT1", "A B"):
        defect(f"transaction type {written!r}", setting("TRNTYPE", written))
    for written in ("eur", "EU", "EURO", "E1R"):
        defect(f"currency {written!r}", setting("CURDEF", written))
    defect("unknown currency", setting("CURDEF", "ZZZ"), "range", dialects=DIALECTS)
    for name in ("CODE", "TRNAMT"):
        defect(f"elements in {name}", setting(name, [["X", "1"]]))

    # Faults in the framing of one dialect.
    def broken(description, dialect, old, new, count=1):
        text = render(document(2000 + len(rows)), dialect)
        changed = text.replace(old, new, count)
        if changed == text:
            raise RuntimeError(f"vector mutation did not apply: {description}")
        add(f"without fault: {description}", text)
        add(description, changed, "syntax")

    for at, header in enumerate(HEADERS):
        key = header.partition(":")[0]
        if at:
            broken(f"missing {key} header", "sgml", header + "\n", "")
        broken(f"unsupported {key} header", "sgml", header + "\n", header + "0\n")
        broken(f"repeated {key} header", "sgml", header + "\n", f"{header}\n{header}\n")
    broken("no blank line after the headers", "sgml", "\n\n", "\n")
    broken("header line without a colon", "sgml", "\n\n", "\njunk\n\n")
    broken("OFXHEADER 101", "sgml", "OFXHEADER:100", "OFXHEADER:101")
    broken("SGML VERSION of another major", "sgml", "VERSION:102", "VERSION:202")
    broken("aggregate closed by another name", "closed", "</STMTTRN>", "</OTHER>")
    broken("an aggregate before the root", "sgml", "<OFX>", "<A>\n<TRNAMT>1</A>\n<OFX>")
    broken("an empty value closed by another name", "sgml", "<CURDEF>", "<EMPTY></OTHER>\n<CURDEF>")
    broken("predefined xml prefix on an element", "xml", "<CURDEF>", "<xml:X/><CURDEF>")
    broken("lowercase DATA value", "sgml", "OFXSGML", "ofxsgml")
    broken("headers missing altogether", "sgml", "\n".join(HEADERS) + "\n\n", "")
    for markup in ("<!-- x -->", "<![CDATA[x]]>", "<?OFX ?>", '<A b="1"></A>', "<a></a>", "<A/>", "<EMPTY>\n", "loose"):
        broken(f"{markup.strip()} in an SGML body", "sgml", "<CURDEF>", markup + "<CURDEF>")
    broken("XML declaration after SGML headers", "sgml", "\n\n", '\n\n<?xml version="1.0"?>\n')
    broken("empty value without its end tag", "sgml", "<TRNAMT>", "<MEMO>\n<TRNAMT>")
    broken("aggregate without its end tag", "sgml", "</STMTTRN>\n", "")
    broken("mismatched end tag", "closed", "</FITID>", "</FITIDX>")
    broken("second byte order mark", "sgml", "OFXHEADER", "\ufeff\ufeffOFXHEADER")
    for dialect in DIALECTS:
        broken(f"text after the root ({dialect})", dialect, "</OFX>\n", "</OFX>\nx\n")
        broken(f"a second root ({dialect})", dialect, "</OFX>\n", "</OFX>\n<OFX></OFX>\n")
        broken(f"unclosed root ({dialect})", dialect, "</OFX>\n", "")
        broken(f"text between elements ({dialect})", dialect, "</STMTTRN>", "</STMTTRN>loose")
    for instruction in (
        "<?OFX?>",
        '<?OFX OFXHEADER="100" VERSION="220"?>',
        '<?OFX OFXHEADER="200" VERSION="102"?>',
        "<?OFX OFXHEADER=200 VERSION=\"220\"?>",
        '<?OFX OFXHEADER="200" VERSION="220" VERSION="220"?>',
        '<?OFX OFXHEADER="200"VERSION="220"?>',
        '<?OFX OFXHEADER="200" VERSION="220" junk?>',
        '<?OFX OFXHEADER="200" VERSION="220" SECURITY="TYPE1"?>',
        '<?OFX OFXHEADER="200" VERSION="220" SECURITY=""?>',
        '<?OFX OFXHEADER="200" VERSION="220" COMPRESSION="ZIP"?>',
        f"{INSTRUCTION}{INSTRUCTION}",
    ):
        broken(f"instruction {instruction}", "xml", INSTRUCTION, instruction)
    broken("namespace", "xml", "<OFX>", '<OFX xmlns="urn:example">')
    broken("prefixed attribute", "xml", "<CURDEF>", '<CURDEF xmlns:a="urn:x" a:b="1">')
    broken("document type", "xml", "<OFX>", "<!DOCTYPE OFX><OFX>")
    broken("row under another case", "xml", "STMTTRN>", "stmttrn>", 2)
    broken("end tag left out in XML", "xml", "</FITID>", "")

    add("without fault: non-string input", render(document(90000), "xml"))
    add("non-string input", None, "type")
    return rows
