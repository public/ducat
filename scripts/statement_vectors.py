"""Independent camt.053 vector model, from the ledger design and the bead's decisions.

This is not a translation of the TypeScript reader. Expat checks the whole XML and rejects DTDs;
ElementTree supplies the tree. Decimal digit strings and Decimal arithmetic supply exact amounts.
The example statements below are made up for these vectors.
"""

import datetime
from decimal import Decimal, localcontext
import re
import xml.etree.ElementTree as ET
from xml.parsers import expat

XML_SPACE = " \t\r\n"
EXPONENT = {"EUR": 2, "USD": 2, "JPY": 0, "KWD": 3, "CLF": 4}
NS = "urn:iso:std:iso:20022:tech:xsd:camt.053.001."


class Problem(Exception):
    def __init__(self, kind):
        self.kind = kind


def refuse():
    raise Problem("syntax")


def get_text(element, required=False):
    if element is not None and len(element):
        refuse()
    value = None if element is None else element.text
    if value is None or not value.strip(XML_SPACE):
        if required:
            refuse()
        return None
    return value


def members(element, name, namespace):
    if element is None:
        return []
    surrounding = (element.text or "") + "".join(child.tail or "" for child in element)
    if surrounding.strip(XML_SPACE):
        refuse()
    return [child for child in element if child.tag == f"{{{namespace}}}{name}"]


def single(element, name, namespace, required=False):
    found = members(element, name, namespace)
    if len(found) > 1 or (required and not found):
        refuse()
    return found[0] if found else None


def field(element, name, namespace, required=False):
    return get_text(single(element, name, namespace, required), required)


def select_code(element, namespace, required=False):
    code_element = single(element, "Cd", namespace)
    private_element = single(element, "Prtry", namespace)
    code = get_text(code_element)
    private = get_text(private_element)
    if code is not None:
        code = code.strip(XML_SPACE)
    if private is not None:
        private = private.strip(XML_SPACE)
    count = int(code_element is not None) + int(private_element is not None)
    if count > 1 or (required and (count != 1 or not (code or private))):
        refuse()
    return (code if code is not None else private, private is not None)


def sign(element):
    value = get_text(element, True).strip(XML_SPACE)
    if value not in ("CRDT", "DBIT"):
        refuse()
    return value


def money_value(element, indicator):
    value = get_text(element, True).strip(XML_SPACE)
    currency = element.get("Ccy", "")
    if not re.fullmatch(r"[A-Z]{3}", currency):
        refuse()
    if currency not in EXPONENT:
        raise Problem("range")
    if not re.fullmatch(r"\+?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)", value):
        refuse()
    whole, _, fraction = value.lstrip("+").partition(".")
    whole = whole.lstrip("0")
    fraction = fraction.rstrip("0")
    significant = (whole + fraction).lstrip("0")
    if len(fraction) > 5 or len(significant) > 18:
        refuse()
    scale = max(EXPONENT[currency], len(fraction))
    with localcontext() as context:
        context.prec = 40
        decimal_value = Decimal((whole or "0") + ("." + fraction if fraction else ""))
        text = format(decimal_value, f".{scale}f")
    if indicator == "DBIT" and not decimal_value.is_zero():
        text = "-" + text
    return {"amount": text, "currency": currency}


def date_value(element, namespace, required=False):
    if element is None:
        if required:
            refuse()
        return None
    day_node = single(element, "Dt", namespace)
    time_node = single(element, "DtTm", namespace)
    if int(day_node is not None) + int(time_node is not None) != 1:
        refuse()
    is_time = time_node is not None
    value = get_text(time_node if is_time else day_node, True).strip(XML_SPACE)
    timezone = r"(?:Z|[+-](?:(?:0[0-9]|1[0-3]):[0-5][0-9]|14:00))?"
    clock = r"T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]+)?" if is_time else ""
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}" + clock + timezone, value):
        refuse()
    try:
        datetime.date.fromisoformat(value[:10])
    except ValueError:
        refuse()
    return value[:10]


def optional(result, key, value):
    if value is not None:
        result[key] = value


def detail(element, namespace, inherited_sign):
    direct = single(element, "Amt", namespace)
    amount_details = single(element, "AmtDtls", namespace)
    tx_amount = single(amount_details, "TxAmt", namespace)
    fallback = single(tx_amount, "Amt", namespace)
    sign_node = single(element, "CdtDbtInd", namespace)
    detail_sign = sign(sign_node) if sign_node is not None else inherited_sign
    refs = single(element, "Refs", namespace)
    result = {}
    amount_node = direct if direct is not None else fallback
    if amount_node is not None:
        result["amount"] = money_value(amount_node, detail_sign)
    optional(result, "endToEndId", field(refs, "EndToEndId", namespace))
    optional(result, "transactionId", field(refs, "TxId", namespace))
    remit = single(element, "RmtInf", namespace)
    texts = [value for child in members(remit, "Ustrd", namespace) if (value := get_text(child)) is not None]
    extra = field(element, "AddtlTxInf", namespace)
    if extra is not None:
        texts.append(extra)
    if texts:
        result["text"] = "\n".join(texts)
    return result


def entry(element, namespace):
    indicator = sign(single(element, "CdtDbtInd", namespace, True))
    amount = money_value(single(element, "Amt", namespace, True), indicator)
    status_node = single(element, "Sts", namespace, True)
    choices = [child for child in status_node if child.tag in (f"{{{namespace}}}Cd", f"{{{namespace}}}Prtry")]
    if choices:
        status_code, proprietary = select_code(status_node, namespace, True)
    else:
        status_code = get_text(status_node, True).strip(XML_SPACE)
        proprietary = False
    status = "other"
    if not proprietary and status_code == "BOOK":
        status = "booked"
    elif not proprietary and status_code == "PDNG":
        status = "pending"
    reversal_text = field(element, "RvslInd", namespace)
    reversal_text = None if reversal_text is None else reversal_text.strip(XML_SPACE)
    if reversal_text is not None and reversal_text not in ("true", "false", "0", "1"):
        refuse()
    result = {"amount": amount, "status": status, "statusCode": status_code, "reversal": reversal_text in ("true", "1")}
    optional(result, "booked", date_value(single(element, "BookgDt", namespace), namespace))
    optional(result, "valued", date_value(single(element, "ValDt", namespace), namespace))
    optional(result, "reference", field(element, "NtryRef", namespace))
    optional(result, "bankReference", field(element, "AcctSvcrRef", namespace))
    optional(result, "text", field(element, "AddtlNtryInf", namespace))
    result["details"] = [detail(transaction, namespace, indicator)
                         for group in members(element, "NtryDtls", namespace)
                         for transaction in members(group, "TxDtls", namespace)]
    return result


def balance(element, namespace):
    balance_type = single(element, "Tp", namespace, True)
    code, proprietary = select_code(single(balance_type, "CdOrPrtry", namespace, True), namespace, True)
    subtype, _ = select_code(single(balance_type, "SubTp", namespace), namespace)
    indicator = sign(single(element, "CdtDbtInd", namespace, True))
    result = {"proprietary" if proprietary else "code": code,
              "amount": money_value(single(element, "Amt", namespace, True), indicator),
              "date": date_value(single(element, "Dt", namespace, True), namespace, True)}
    optional(result, "subtype", subtype)
    return result


def statement(element, namespace):
    identifier = field(element, "Id", namespace, True)
    account = single(element, "Acct", namespace, True)
    account_id = single(account, "Id", namespace)
    iban_node = single(account_id, "IBAN", namespace)
    other_node = single(account_id, "Othr", namespace)
    if iban_node is not None and other_node is not None:
        refuse()
    account_result = {}
    optional(account_result, "iban", get_text(iban_node))
    optional(account_result, "other", field(other_node, "Id", namespace))
    optional(account_result, "currency", field(account, "Ccy", namespace))
    return {"id": identifier, "account": account_result,
            "balances": [balance(item, namespace) for item in members(element, "Bal", namespace)],
            "entries": [entry(item, namespace) for item in members(element, "Ntry", namespace)]}


def read_statement(xml):
    if not isinstance(xml, str):
        raise Problem("type")
    parser = expat.ParserCreate()
    parser.StartDoctypeDeclHandler = lambda *_: refuse()
    # This reader deliberately supports XML 1.0 declarations only.
    def xml_declaration(version, _encoding, _standalone):
        if version != '1.0':
            refuse()
    parser.XmlDeclHandler = xml_declaration
    try:
        parser.Parse(xml, True)
        root = ET.fromstring(xml)
    except (expat.ExpatError, ET.ParseError):
        refuse()
    if not isinstance(root.tag, str) or not root.tag.startswith("{"):
        refuse()
    namespace, name = root.tag[1:].split("}", 1)
    if name != "Document" or namespace not in {NS + str(version).zfill(2) for version in range(2, 14)}:
        refuse()
    body = single(root, "BkToCstmrStmt", namespace, True)
    statements = members(body, "Stmt", namespace)
    if not statements:
        refuse()
    return [statement(item, namespace) for item in statements]


def sample(number):
    return (f'<Document xmlns="{NS}08"><BkToCstmrStmt><Stmt><Id>statement-{number}</Id>'
            '<Acct><Id><IBAN>EXAMPLE-IBAN</IBAN></Id><Ccy>EUR</Ccy></Acct>'
            '<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp>'
            '<Amt Ccy="EUR">10.00</Amt><CdtDbtInd>CRDT</CdtDbtInd>'
            '<Dt><Dt>2026-12-30</Dt></Dt></Bal>'
            '<Ntry><NtryRef>row-example</NtryRef><Amt Ccy="EUR">1.25</Amt>'
            '<CdtDbtInd>CRDT</CdtDbtInd><RvslInd>false</RvslInd>'
            '<Sts><Cd>BOOK</Cd></Sts></Ntry></Stmt></BkToCstmrStmt></Document>')


def statement_rows():
    rows = []

    def add(description, xml, expected=None):
        try:
            result = {"statements": read_statement(xml)}
        except Problem as error:
            result = {"error": error.kind}
        if expected is None and "error" in result:
            raise RuntimeError(f"accepted vector {description}: {result}")
        if expected is not None and result != {"error": expected}:
            raise RuntimeError(f"refused vector {description}: {result}, expected {expected}")
        rows.append({"description": description, "xml": xml, "result": result})

    # Every refusal changes just one thing in a distinct accepted file.
    defects = [
        ("empty statement id", lambda s: re.sub(r'<Id>statement-[0-9]+</Id>', '<Id/>', s, count=1), "syntax"),
        ("missing account", lambda s: s.replace('<Acct><Id><IBAN>EXAMPLE-IBAN</IBAN></Id><Ccy>EUR</Ccy></Acct>', '', 1), "syntax"),
        ("both account identifiers", lambda s: s.replace('</IBAN>', '</IBAN><Othr><Id>EXAMPLE</Id></Othr>', 1), "syntax"),
        ("missing amount", lambda s: s.replace('<Amt Ccy="EUR">1.25</Amt>', '', 1), "syntax"),
        ("duplicate entry amount", lambda s: s.replace('<Amt Ccy="EUR">1.25</Amt>', '<Amt Ccy="EUR">1.25</Amt><Amt Ccy="EUR">1.25</Amt>', 1), "syntax"),
        ("entry amount only in a detail", lambda s: s.replace('<Amt Ccy="EUR">1.25</Amt>', '<NtryDtls><TxDtls><Amt Ccy="EUR">1.25</Amt></TxDtls></NtryDtls>', 1), "syntax"),
        ("negative zero", lambda s: s.replace('>1.25</Amt>', '>-0</Amt>', 1), "syntax"),
        ("exponent", lambda s: s.replace('>1.25</Amt>', '>1e2</Amt>', 1), "syntax"),
        ("empty amount", lambda s: s.replace('>1.25</Amt>', '></Amt>', 1), "syntax"),
        ("too many decimal places", lambda s: s.replace('>1.25</Amt>', '>1.123456</Amt>', 1), "syntax"),
        ("too many significant digits", lambda s: s.replace('>1.25</Amt>', '>1234567890123456789</Amt>', 1), "syntax"),
        ("lowercase currency", lambda s: s.replace('Ccy="EUR">1.25', 'Ccy="eur">1.25', 1), "syntax"),
        ("unknown currency", lambda s: s.replace('Ccy="EUR">1.25', 'Ccy="ZZZ">1.25', 1), "range"),
        ("missing indicator", lambda s: s.replace('<CdtDbtInd>CRDT</CdtDbtInd><RvslInd>', '<RvslInd>', 1), "syntax"),
        ("bad indicator", lambda s: s.replace('CRDT</CdtDbtInd><RvslInd>', 'DEBIT</CdtDbtInd><RvslInd>', 1), "syntax"),
        ("missing status", lambda s: s.replace('<Sts><Cd>BOOK</Cd></Sts>', '', 1), "syntax"),
        ("empty status", lambda s: s.replace('<Cd>BOOK</Cd>', '<Cd/>', 1), "syntax"),
        ("duplicate status", lambda s: s.replace('</Sts>', '</Sts><Sts>BOOK</Sts>', 1), "syntax"),
        ("two status choices", lambda s: s.replace('<Cd>BOOK</Cd>', '<Cd>BOOK</Cd><Prtry>BOOK</Prtry>', 1), "syntax"),
        ("empty balance code", lambda s: s.replace('<Cd>OPBD</Cd>', '<Cd/>', 1), "syntax"),
        ("missing balance date", lambda s: s.replace('<Dt><Dt>2026-12-30</Dt></Dt>', '', 1), "syntax"),
        ("impossible day", lambda s: s.replace('2026-12-30', '2026-02-30', 1), "syntax"),
        ("year not four digits", lambda s: s.replace('2026-12-30', '02026-12-30', 1), "syntax"),
        ("bad boolean", lambda s: s.replace('<RvslInd>false</RvslInd>', '<RvslInd>maybe</RvslInd>', 1), "syntax"),
        ("child in amount", lambda s: s.replace('>1.25</Amt>', '>1<x/>.25</Amt>', 1), "syntax"),
        ("child in indicator", lambda s: s.replace('CRDT</CdtDbtInd><RvslInd>', 'CR<x/>DT</CdtDbtInd><RvslInd>', 1), "syntax"),
        ("child in date", lambda s: s.replace('2026-12-30', '2026<x/>-12-30', 1), "syntax"),
        ("mixed status text", lambda s: s.replace('<Sts><Cd>BOOK', '<Sts>PDNG<Cd>BOOK', 1), "syntax"),
        ("mixed statement text", lambda s: s.replace('<Stmt><Id>', '<Stmt>bad<Id>', 1), "syntax"),
        ("non-XML space on amount", lambda s: s.replace('>1.25</Amt>', '>\u00a01.25</Amt>', 1), "syntax"),
        ("bare ampersand", lambda s: s.replace('row-example', 'row&example', 1), "syntax"),
        ("unknown entity", lambda s: s.replace('row-example', 'row&unknown;example', 1), "syntax"),
        ("forbidden character", lambda s: s.replace('row-example', 'row\u0001example', 1), "syntax"),
        ("unclosed document", lambda s: s[:-1], "syntax"),
        ("mismatched tag", lambda s: s.replace('</Ntry>', '</Wrong>', 1), "syntax"),
        ("second root", lambda s: s + '<Other/>', "syntax"),
        ("text after root", lambda s: s + 'stray', "syntax"),
        ("doctype", lambda s: '<!DOCTYPE Document>' + s, "syntax"),
        ("wrong root", lambda s: s.replace('<Document ', '<Wrong ', 1).replace('</Document>', '</Wrong>', 1), "syntax"),
        ("unsupported version 01", lambda s: s.replace(NS + '08', NS + '01', 1), "syntax"),
        ("unsupported version 14", lambda s: s.replace(NS + '08', NS + '14', 1), "syntax"),
        ("24 hour date-time", lambda s: s.replace('</Ntry>', '<BookgDt><DtTm>2026-12-30T24:00:00Z</DtTm></BookgDt></Ntry>', 1), "syntax"),
        ("timezone beyond 14:00", lambda s: s.replace('</Ntry>', '<BookgDt><DtTm>2026-12-30T23:59:00+14:01</DtTm></BookgDt></Ntry>', 1), "syntax"),
        ("year zero", lambda s: s.replace('2026-12-30', '0000-12-30', 1), "syntax"),
        ("non-leap February", lambda s: s.replace('2026-12-30', '2023-02-29', 1), "syntax"),
        ("forbidden numeric reference", lambda s: s.replace('row-example', 'row&#0;example', 1), "syntax"),
        ("non-leap century", lambda s: s.replace('2026-12-30', '1900-02-29', 1), "syntax"),
        ("empty XML declaration", lambda s: '<?xml?>' + s, "syntax"),
        ("XML 1.1 declaration", lambda s: '<?xml version="1.1"?>' + s, "syntax"),
        ("declaration without version", lambda s: '<?xml encoding="UTF-8"?>' + s, "syntax"),
        ("invalid declaration encoding", lambda s: '<?xml version="1.0" encoding="1bad"?>' + s, "syntax"),
        ("invalid standalone", lambda s: '<?xml version="1.0" standalone="maybe"?>' + s, "syntax"),
        ("declaration without separator", lambda s: '<?xml version="1.0"encoding="UTF-8"?>' + s, "syntax"),
        ("declaration fields out of order", lambda s: '<?xml version="1.0" standalone="yes" encoding="UTF-8"?>' + s, "syntax"),
        ("duplicate declaration version", lambda s: '<?xml version="1.0" version="1.0"?>' + s, "syntax"),
        ("comment ending in hyphen", lambda s: '<!--x--->' + s, "syntax"),
        ("xmlns URI bound to prefix", lambda s: s.replace('<Document ', '<Document xmlns:x="http://www.w3.org/2000/xmlns/" ', 1), "syntax"),
        ("xml URI bound to another prefix", lambda s: s.replace('<Document ', '<Document xmlns:x="http://www.w3.org/XML/1998/namespace" ', 1), "syntax"),
        ("xml prefix bound elsewhere", lambda s: s.replace('<Document ', '<Document xmlns:xml="urn:other" ', 1), "syntax"),
        ("xmlns URI bound as default", lambda s: s.replace('</Stmt>', '<Unseen xmlns="http://www.w3.org/2000/xmlns/"/></Stmt>', 1), "syntax"),
        ("xml URI bound as default", lambda s: s.replace('</Stmt>', '<Unseen xmlns="http://www.w3.org/XML/1998/namespace"/></Stmt>', 1), "syntax"),
        ("duplicate expanded attributes through aliases", lambda s: s.replace('<Document ', '<Document xmlns:a="urn:same" xmlns:b="urn:same" a:first="1" b:first="2" ', 1), "syntax"),
        ("malformed numeric reference on second line", lambda s: s.replace('row-example', 'row-example\n&#xG;', 1), "syntax"),
        ("raw text delimiter on second line", lambda s: s.replace('row-example', 'row-example\n]]>', 1), "syntax"),
    ]
    for index, (description, change, kind) in enumerate(defects):
        original = sample(index)
        bad = change(original)
        if bad == original:
            raise RuntimeError(f"vector mutation did not apply: {description}")
        add(f"without fault: {description}", original)
        add(description, bad, kind)
    add('without fault: non-string input', sample(90000))
    add('non-string input', None, 'type')

    for version in range(2, 14):
        xml = sample(100 + version).replace(NS + '08', NS + str(version).zfill(2), 1)
        if version <= 6:
            xml = xml.replace('<Sts><Cd>BOOK</Cd></Sts>', '<Sts>BOOK</Sts>')
        add(f"supported version {version:02}", xml)
    for number, (indicator, reversal) in enumerate((('CRDT', 'false'), ('CRDT', 'true'), ('DBIT', 'false'), ('DBIT', 'true'))):
        xml = sample(200 + number).replace('<CdtDbtInd>CRDT</CdtDbtInd><RvslInd>false', f'<CdtDbtInd>{indicator}</CdtDbtInd><RvslInd>{reversal}')
        add(f"{indicator} with reversal {reversal}", xml)
    for number, value in enumerate(('BOOK', 'PDNG', 'INFO', 'FUTR', 'UNKN')):
        add(f"status {value}", sample(300 + number).replace('<Cd>BOOK</Cd>', f'<Cd>{value}</Cd>'))
    add('proprietary BOOK is not booked', sample(400).replace('<Cd>BOOK</Cd>', '<Prtry>BOOK</Prtry>'))
    add('padded BOOK is booked', sample(401).replace('<Cd>BOOK</Cd>', '<Cd> \n BOOK \t</Cd>'))
    add('padded balance and subtype codes', sample(402).replace('<Cd>OPBD</Cd>', '<Cd> OPBD </Cd>').replace('</CdOrPrtry>', '</CdOrPrtry><SubTp><Prtry> INTM </Prtry></SubTp>'))
    add('proprietary opening label stays proprietary', sample(403).replace('<Cd>OPBD</Cd>', '<Prtry>OPBD</Prtry>'))
    add('no account identifier', sample(404).replace('<Id><IBAN>EXAMPLE-IBAN</IBAN></Id>', ''))
    add('zero with debit is never negative zero', sample(405).replace('>1.25</Amt>', '>0</Amt>').replace('CRDT</CdtDbtInd><RvslInd>', 'DBIT</CdtDbtInd><RvslInd>'))
    add('exact digits and trailing zeros', sample(406).replace('>1.25</Amt>', '> +0001.2300000 </Amt>'))
    add('five decimal places', sample(407).replace('>1.25</Amt>', '>0.00001</Amt>'))
    add('a reference of non-XML whitespace is present', sample(408).replace('row-example', '\u00a0'))
    add('an empty optional reference is left out', sample(409).replace('row-example', ' '))
    add('date and datetime keep the written day', sample(410).replace('</Ntry>', '<BookgDt><DtTm>2026-12-30T23:59:00-05:00</DtTm></BookgDt><ValDt><Dt>2026-12-30Z</Dt></ValDt></Ntry>'))
    add('timezone at 14:00 is valid', sample(417).replace('</Ntry>', '<BookgDt><DtTm>2026-12-30T23:59:00+14:00</DtTm></BookgDt></Ntry>'))
    add('numeric reversal true', sample(418).replace('<RvslInd>false</RvslInd>', '<RvslInd>1</RvslInd>'))
    add('numeric reversal false', sample(419).replace('<RvslInd>false</RvslInd>', '<RvslInd>0</RvslInd>'))
    add('missing reversal defaults false', sample(420).replace('<RvslInd>false</RvslInd>', ''))
    add('leap day is valid', sample(421).replace('2026-12-30', '2024-02-29', 1))
    add('four-hundred-year leap day is valid', sample(424).replace('2026-12-30', '2000-02-29', 1))
    add('eighteen significant digits', sample(422).replace('>1.25</Amt>', '>123456789012345678</Amt>', 1))
    add('non-XML whitespace around status is not trimmed', sample(423).replace('<Cd>BOOK</Cd>', '<Cd>\u00a0BOOK\u00a0</Cd>', 1))
    add('XML 1.0 declaration with metadata', '\ufeff<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + sample(425))
    add('XML 1.0 declaration with standalone no', "<?xml version='1.0' standalone='no'?>" + sample(426))
    add('ordinary instruction and legal comments', '<?xml-stylesheet type="text/xsl"?><!----><!--x-y-->' + sample(427))
    add('legal xml prefix declaration', sample(428).replace('<Document ', '<Document xmlns:xml="http://www.w3.org/XML/1998/namespace" xml:lang="en" ', 1))
    add('ordinary default namespace on ignored element', sample(429).replace('</Stmt>', '<Unseen xmlns="urn:ordinary"/></Stmt>', 1))
    add('aliases with distinct attribute local names', sample(430).replace('<Document ', '<Document xmlns:a="urn:same" xmlns:b="urn:same" a:first="1" b:second="2" ', 1))
    add('same local attribute in different namespaces', sample(431).replace('<Document ', '<Document xmlns:a="urn:first" xmlns:b="urn:second" a:first="1" b:first="2" ', 1))
    add('comments and CDATA are not entries', sample(411).replace('</Ntry>', '<AddtlNtryInf><![CDATA[<Ntry/>]]>&amp;</AddtlNtryInf><!-- <Ntry/> --></Ntry>'))
    add('doctype text in CDATA is not a doctype', sample(412).replace('</Ntry>', '<AddtlNtryInf><![CDATA[<!DOCTYPE fake>]]></AddtlNtryInf></Ntry>'))
    add('all detail groups stay on one entry', sample(413).replace('</Ntry>', '<NtryDtls><TxDtls><Amt Ccy="USD">2.50</Amt><CdtDbtInd>DBIT</CdtDbtInd><Refs><EndToEndId>first</EndToEndId></Refs><RmtInf><Ustrd>a</Ustrd><Ustrd>b</Ustrd></RmtInf><AddtlTxInf>c</AddtlTxInf></TxDtls></NtryDtls><NtryDtls><TxDtls><AmtDtls><TxAmt><Amt Ccy="JPY">3</Amt></TxAmt></AmtDtls><Refs><TxId>second</TxId></Refs></TxDtls><TxDtls/></NtryDtls></Ntry>'))
    add('multiple statements retain order', sample(414).replace('</Stmt></BkToCstmrStmt>', '</Stmt><Stmt><Id>second</Id><Acct/></Stmt></BkToCstmrStmt>'))
    add('version 02 inherits entry sign for fallback detail', sample(415).replace(NS + '08', NS + '02', 1).replace('<Sts><Cd>BOOK</Cd></Sts>', '<Sts>BOOK</Sts>').replace('CRDT</CdtDbtInd><RvslInd>', 'DBIT</CdtDbtInd><RvslInd>').replace('</Ntry>', '<NtryDtls><TxDtls><AmtDtls><TxAmt><Amt Ccy="EUR">7</Amt></TxAmt></AmtDtls></TxDtls></NtryDtls></Ntry>'))
    add('direct detail amount precedes fallback', sample(416).replace('</Ntry>', '<NtryDtls><TxDtls><Amt Ccy="USD">3</Amt><AmtDtls><TxAmt><Amt Ccy="EUR">9</Amt></TxAmt></AmtDtls></TxDtls></NtryDtls></Ntry>'))
    return rows
