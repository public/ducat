# `@ducatjs/money/ledger/statements`

`parseCamt053` reads statement entries from a **string** containing camt.053 XML. It does not make transactions, match entries, write statements, fetch anything, or read camt.052 or camt.054. [`parseMt940`](#parsemt940) reads a bounded profile of MT940 text, and [`parseOfx`](#parseofx) one of OFX bank and card statements, into the same [`Statement`](#parsecamt053) shape. This entry registers the ISO currency table; it does not load `/ledger` and is not re-exported by `/fn` or `/all`.

For the camt.053 reader the XSDs for camt.053.001.01 through .13, distributed in `camt-parser@2.1.0`, were compared with each other and with six npm parsers: `@stmtrecon/parser@1.1.0`, `dsh-bankrec@0.2.16`, `camt-parser@2.1.0`, `@financica/camt053@0.4.0`, `@fin.cx/camt@2.2.1` and `@ekwo-ai/bank-statement-formats@0.38.0`. The standard's text was not read. This page does not claim conformance or that a particular bank's files are read. The examples and fixtures are invented; their account identifiers are obvious examples, not real IBANs.

## `parseCamt053`

<!-- doctest: skip (declarations) -->

```ts
import type { Money } from '@ducatjs/money';

interface StatementBalance {
  readonly code?: string;
  readonly proprietary?: string;
  readonly subtype?: string;
  readonly amount: Money;
  readonly date: string;
}
interface StatementDetail {
  readonly amount?: Money;
  readonly endToEndId?: string;
  readonly transactionId?: string;
  readonly text?: string;
}
interface StatementEntry {
  readonly amount: Money;
  readonly booked?: string;
  readonly valued?: string;
  readonly status: 'booked' | 'pending' | 'other';
  readonly statusCode?: string;
  readonly reversal: boolean;
  readonly reference?: string;
  readonly bankReference?: string;
  readonly text?: string;
  readonly details: readonly StatementDetail[];
}
interface Statement {
  readonly id: string;
  readonly account: { readonly iban?: string; readonly other?: string; readonly currency?: string };
  readonly balances: readonly StatementBalance[];
  readonly entries: readonly StatementEntry[];
}
function parseCamt053(xml: string): readonly Statement[];
```

A `Statement` holds `StatementBalance` and `StatementEntry` values; each entry holds `StatementDetail` values. There is one `Statement` per `Stmt`, in file order. `id` is `Stmt/Id`. `Acct` is required, but an account without either an IBAN or another id is accepted in every supported version: `Acct/Id` is optional from .09, and neither property is then returned. `account.currency` is `Acct/Ccy` as written, not checked as a currency. Empty or absent optional text is left out; otherwise free text and references are returned as written, including their surrounding whitespace. Empty means only XML whitespace (space, tab, carriage return and line feed), not a non-breaking space.

### Amounts and balances

Each `amount` is a signed `Money` on the account's side, as an asset account's leg is: `CRDT` is positive, `DBIT` negative. The sign comes **only** from `CdtDbtInd`; `reversal` records `RvslInd` and never flips it a second time. `RvslInd` accepts `true`, `false`, `1` or `0`; when absent, `reversal` is false. Balances use the same sign rule. Zero is zero under either indicator, never negative zero. Missing, empty or other indicators are refused.

An amount is read as decimal text, without a number conversion. XML whitespace around it and a leading `+` are accepted. A minus sign (even on zero), an exponent, a missing or empty amount, or another non-decimal form is refused. The amount may have at most 18 significant digits and five fractional digits, counting as the XSD facets do: leading zeros and fractional trailing zeros do not count. Its scale is the larger of the currency's exponent and the fractional digits that count. `Ccy` is required and must be three capital letters. A well-formed code not known to ducat is a `RangeError` naming the code and the place; a malformed one is a `SyntaxError`.

A balance has **exactly one** of `code` (the `Cd`) and `proprietary` (the `Prtry`), so a proprietary `OPBD` is not the opening balance code. `subtype` is `Bal/Tp/SubTp`'s `Cd` or `Prtry`: for example, `INTM` identifies an intermediate page balance rather than a statement balance. Codes and subtypes are trimmed of XML whitespace. `parseMt940` uses the same ISO codes for its opening and closing balances.

### Entries and batches

Both the plain `Sts` used through .06 and `Sts/Cd` used from .07 are read. XML whitespace around status codes is trimmed; `statusCode` contains the resulting text. `BOOK` is `booked`, `PDNG` is `pending`, and all other codes, including `INFO`, `FUTR` and unknown codes, are `other`. A `Sts/Prtry` is always `other`, even if its value is `BOOK`. Missing or empty status is refused rather than assumed booked. Return of an entry does not say it is safe to post: post only entries whose status is `booked`.

Every `Ntry` is returned, including pending and other entries. A batch remains **one** entry. Its `details` are the `TxDtls` of **all** its `NtryDtls`, in file order. Do not post both the batch entry and its details: that counts the same money twice. Detail amounts are not added or checked against the entry. A detail takes `TxDtls/Amt` if present, otherwise `AmtDtls/TxAmt/Amt`, in that amount's own currency; it may have no amount. Its sign is its own `CdtDbtInd`, or the entry's if absent. In .02 the detail has no indicator, so the entry's is used. `endToEndId` and `transactionId` come from `Refs`; detail `text` is its `RmtInf/Ustrd` texts followed by `AddtlTxInf`, joined with line feeds. Entry `text` is `AddtlNtryInf`.

`reference` is `NtryRef`, and `bankReference` is `AcctSvcrRef`. Values such as `NOTPROVIDED` and `NONREF` are returned unchanged, not treated as missing. They are not unique identifiers: using either as an id or idempotency key would make unrelated payments one. If there is no reliable reference, retain a stable, unique identifier of your own for each row across retries; do not invent one from the amount and date alone.

The output does not preserve pages, batch counts, charges, parties or entry summaries. A file may be one page of several: `parseCamt053` does **not** require opening balance plus booked entries to equal closing balance. [Read a bank statement](../how-to/read-a-bank-statement.md) shows that comparison as a caller's check, including a file with a missing entry.

[`parseMt940`](#parsemt940) and [`parseOfx`](#parseofx) return the same shape.

### Dates

`booked` and `valued`, and a balance's `date`, are `YYYY-MM-DD`. For `DtTm` the date part is taken **as written**, without shifting a time zone; for `Dt`, an optional `Z` or numeric zone is left off. The reader accepts a time with hours 00–23 and valid minutes and seconds, optionally with fractional seconds and a zone no larger than ±14:00; it refuses `24:00:00`. A year not written with four digits, year zero, an impossible day, an invalid time or zone, an empty date, or both `Dt` and `DtTm` at one place is refused.

### XML and errors

The root must be `Document` in the camt.053.001.02 through .13 namespace. Version .01 has another structure and is refused; .14 and later are refused because no XSD for them was compared. The error names a recognisable unsupported version. A document without `BkToCstmrStmt` or without a `Stmt` is refused, not returned as an empty list. Prefixes are accepted and elements are read by their **place and namespace**. Unknown elements and other namespaces beside the read fields are skipped. A singleton read field that stands twice is refused. A child element of any namespace inside a text value is refused, as is non-XML-whitespace text beside children in a container the reader uses; this prevents separate pieces from being joined into a different amount or code. Text length limits from the XSDs are not enforced.

The five predefined entities and numeric character references are read, as are comments, processing instructions, CDATA and an initial byte order mark. CRLF and CR are normalised to LF. Tags inside comments or CDATA are not elements. An optional XML declaration must be at the start, after any byte order mark, and must declare version `1.0`; it may also give an encoding name, `standalone="yes"` or `"no"`, or both, with the encoding first. Each value must be quoted. The caller decodes bytes into a string: the encoding declaration is metadata and does not decode or verify those bytes. Other XML versions and malformed declarations are refused.

The `xml` prefix is predefined and may be explicitly bound only to `http://www.w3.org/XML/1998/namespace`; that URI cannot be bound to another prefix or as the default. The `http://www.w3.org/2000/xmlns/` URI cannot be bound, including as the default. Duplicate attributes with the same expanded name are refused, even when their prefixes differ. Comment bodies containing `--` or ending in `-` are refused. A DOCTYPE is refused: user-defined entities are never expanded. Bare `&`, unknown or unclosed entity references, forbidden XML characters, `]]>` in ordinary text, mismatched or unclosed tags, a second root and non-whitespace text outside the root are refused. The reader checks XML names as non-empty delimiter-separated names with at most one non-edge colon, not against every XML Unicode name range, so some nonstandard names in skipped elements can pass; it is not a general XML validator.

A non-string input throws `TypeError`. A malformed document, missing or invalid required value, invalid currency syntax, duplicate singleton or unsupported version throws `SyntaxError`. A syntactically valid but unknown currency throws `RangeError`. Extraction errors name the statement and, for an entry, its position; XML errors name a line and, where known, the cause. Error messages do not repeat an IBAN, a name, or long pieces of the input.

The result and its statements, accounts, balances, entries, details, arrays and Money values are frozen. Work is linear in the length of the text; the reader parses the entire document before returning anything, so a truncated file cannot return its earlier entries.

## `parseMt940`

<!-- doctest: skip (declarations) -->

```ts
function parseMt940(text: string): readonly Statement[];
```

It reads MT940 **text** that you have already decoded into a string (ducat does not guess or check an encoding), and returns one `Statement`, the shape below, per finished message in file order. It does not merge pages, sort, remove repeated rows, match or post. What it accepts is a **bounded profile**, not general MT940: the implementations compared, `mt940js@1.3.5`, `mt940-js@1.0.0`, `@robinmalfait/mt940-parser@1.1.3`, `@stmtrecon/parser@1.1.0` and `dsh-bankrec@0.2.16`, disagree on reversal signs, dates, references and framing. The standard's text was not read. This page does not claim conformance, or that a particular bank's files are read. See [Read a bank statement](../how-to/read-a-bank-statement.md#read-an-mt940-file) for an example.

### Framing

Lines end in LF or CRLF; a carriage return without a line feed is refused. One initial byte order mark is allowed. Lines that hold only spaces and tabs may stand before, between and after messages, and each message starts on a new line. Anything else outside a message is refused, including `$` separators. A message is one of:

- **bare**: its first line starts with `:20:` and it ends with a line that is exactly `-`;
- **wrapped**, in the manner of SWIFT FIN: one line `{1:…}{2:I940…}` or `{1:…}{2:O940…}`, an optional `{3:…}`, then `{4:` and the end of the line; the body; a line `-}`, which may be followed on the same line by one `{5:…}` and nothing else, not even a space.

A wrapper block is taken to end where its braces balance. Its contents are not read or checked, apart from the `I940` or `O940` that starts block 2, so this is not validation of a FIN message. A text with no message, a missing or wrong terminator, or a partial last message is refused whole: earlier messages are never returned alone. A file cut off after a complete `-}` and before its `{5:…}` trailer is a complete message, and cannot be told apart from one that had none.

### Tags

The tags stand in this order, and no others are read:

| tag             | how often  | what is kept                                             |
| --------------- | ---------- | -------------------------------------------------------- |
| `:20:`          | once       | `id`, as written                                         |
| `:21:`          | optionally | checked, not returned                                    |
| `:25:`          | once       | `account.other`, as written                              |
| `:28C:`         | once       | checked (1–5 digits, optionally `/` and 1–5), not kept   |
| `:60F:`/`:60M:` | once       | a balance, `code: 'OPBD'`                                |
| `:61:`          | any number | an entry, each optionally followed by one `:86:`, `text` |
| `:62F:`/`:62M:` | once       | a balance, `code: 'CLBD'`                                |
| `:64:`          | optionally | a balance, `proprietary: '64'`                           |
| `:65:`          | any number | a balance each, `proprietary: '65'`                      |
| `:86:`          | optionally | information about the statement: checked, not returned   |

`60M` and `62M` balances also have `subtype: 'INTM'`: they belong to a page, not the whole statement. Missing, repeated or misplaced tags and any other tag, such as `:25P:`, `:28:` or an MT942 tag, are refused. `:20:`, `:21:` and `:25:` must hold something other than spaces and tabs. `:25:` is never taken to be an IBAN, there is no `account.currency`, and neither `id` nor anything else is a globally unique statement identifier. If your workflow needs page numbers or `:21:`, keep them from the source file.

### Amounts and balances

A balance is `C` or `D`, a date `YYMMDD`, three capital letters of currency and an amount, such as `C261230EUR100,00`. All balances of one message have the same currency, which is also the currency of its entries. An amount is digits, a comma that must be there, and any number of further digits, at most 15 characters with the comma: no dot, sign, exponent or space. It is read as decimal text, never through a number. Its scale is the larger of the currency's exponent and the decimals left after trailing zeros, so decimals beyond the currency's are kept: `1,23456` EUR stays `1.23456`. These limits are this profile's and are not a statement about SWIFT's limits for a currency. Balances of `C` are positive, `D` negative, and zero is never negative zero. Opening balance plus entries is **not** required to equal closing balance.

### Entries

A `:61:` line is, without spaces between the parts:

1. the value date `YYMMDD`;
2. optionally the entry date `MMDD`;
3. `C`, `D`, `RC` or `RD`;
4. optionally one capital letter, which must be the third letter of the currency;
5. the amount;
6. a type code: `S`, `N` or `F` and three capitals or digits;
7. the customer reference, then optionally `//` and the bank reference.

The amount is signed on the account's side: `C` and `RD` are positive, `D` and `RC` negative. `RC` takes a credit back and `RD` gives a debit back; `reversal` is true for both and the sign is applied once, so do not reverse it again. The references are split at the first `//`, must each hold something other than spaces and tabs, and are returned whole and unchanged, including `NONREF`. Neither need be unique. Every entry has `status: 'booked'` and empty `details`, and no `statusCode`: MT940 rows have no status, and this does not say that a row is safe to post. The funds letter and type code are checked and not returned. One more line, not starting `:` or `-` and not blank, may follow the `:61:` line; it is not returned.

The `:86:` after a `:61:` is the entry's `text`: its lines, joined with line feeds, with spaces kept. It is left out if every line is empty. A line of narrative cannot start with `:` or `-`, and a line that has the form of a tag **is** read as that tag. Banks' own structures inside `:86:` are not interpreted.

### Dates

A six-digit date is `20YY-MM-DD`: only 2000 to 2099, with no pivot to 1900, no clock, locale or time zone. It must exist in the calendar. `valued` is the `:61:` value date. The entry date has no year, so `booked` is **inferred**: of that month and day in the years before, of and after the value date, the one closest to the value date and at most 183 days from it. If none is, or two are equally close, the input is refused. The result can fall in 1999 or 2100. The year is this rule's, not a fact stated by the file. Without an entry date `booked` is left out; `valued` is not copied into it.

### Errors and limits

A non-string throws `TypeError`. A syntactically valid but unknown currency throws `RangeError`. Everything else refused throws `SyntaxError`. Errors name the message, counted from 0, the line of the file, counted from 1, and a fixed reason (a bare carriage return and an empty file name no message); they repeat nothing read from the file. The result and everything in it are frozen. Work is linear in the length of the text.

## `parseOfx`

<!-- doctest: skip (declarations) -->

```ts
function parseOfx(text: string): readonly Statement[];
```

It reads one **decoded** OFX document, 1.x SGML or 2.x XML, and returns a [`Statement`](#parsecamt053) for every bank and card statement response, in file order. It reads all of them or throws: it never returns the good part of a bad file. It does not merge accounts or responses, sort, remove repeated rows, apply corrections, match, post, write or fetch. What it accepts is a **bounded profile**, not general OFX. The implementations compared, `ofx4js@2.1.0` (for the data model), `ofx-js@1.1.2`, `ofx-typed@0.1.0`, `ofx-qbo-parser@0.1.0` and `open-statements@0.2.1`, disagree on truncated files, statuses, dates and default currencies. No OFX specification text was read. This page does not claim conformance, or that a particular bank's files are read. See [Read a bank statement](../how-to/read-a-bank-statement.md#read-an-ofx-file) for an example.

### The two dialects

A text that starts, after an optional byte order mark, with `OFXHEADER:` is SGML. Anything else is read as XML, and is never retried as SGML.

**SGML** starts with `KEY:VALUE` lines in printable ASCII, ending LF or CRLF, then a blank line:

```text
OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
COMPRESSION:NONE
CHARSET:1252

<OFX>
<SIGNONMSGSRSV1>…
```

The first five must each be there once, in any order after the first, with those values (`VERSION` any `1nn`). Other keys may each stand once and are not used: `CHARSET` and `ENCODING` do not decode anything, you do. The body has one root element. Tag names are capitals, digits, `.` and `_`, without attributes; there are no comments, CDATA sections or processing instructions. A value that is not blank may leave out its end tag. An empty value needs it, and so does every element that holds elements. Spaces, tabs and line ends around a value are trimmed, CRLF inside it becomes LF, and `&amp;`, `&lt;` and `&gt;` are decoded once; any other `&` stays as written.

**XML** is read by the same XML reader as [camt.053](#xml-and-errors): well-formed, no DOCTYPE, no user-defined entities. That includes a document with no XML declaration and no OFX instruction. The declaration is optional, and so is `<?OFX …?>` before the root, which if present stands once and has quoted attributes: `OFXHEADER="200"`, `VERSION="2nn"`, and `SECURITY` and `COMPRESSION` only as `NONE` if given. Other attributes of it are not used. Attributes of elements without a namespace are ignored. **Any namespace is refused**: a prefix on an element or attribute, `xml:lang` included, or an `xmlns` declaration.

### What is read

```text
OFX
  SIGNONMSGSRSV1 / SONRS / STATUS
  BANKMSGSRSV1 / STMTTRNRS / TRNUID, STATUS, STMTRS
    STMTRS: CURDEF, BANKACCTFROM / ACCTID, BANKTRANLIST, LEDGERBAL?, AVAILBAL?
      BANKTRANLIST: DTSTART, DTEND, STMTTRN…
  CREDITCARDMSGSRSV1 / CCSTMTTRNRS / TRNUID, STATUS, CCSTMTRS
    CCSTMTRS: as STMTRS, with CCACCTFROM
```

There is one sign-on response and at least one statement response; each message set stands at most once, may hold several responses, and no other message set is accepted. Every `STATUS` has `CODE` `0`, written exactly so, and `SEVERITY` if present is `INFO` or `WARN`. One failed response refuses the file.

| field                            | becomes                                                            |
| -------------------------------- | ------------------------------------------------------------------ |
| `TRNUID`                         | `id`, which need not be unique                                     |
| `CURDEF`                         | `account.currency`, and the currency of every amount               |
| `ACCTID`                         | `account.other`; never taken to be an IBAN                         |
| `LEDGERBAL`, `AVAILBAL`          | balances `proprietary: 'LEDGERBAL'` or `'AVAILBAL'`, in file order |
| `BALAMT`, `DTASOF`               | a balance's `amount` and `date`                                    |
| `TRNAMT`                         | an entry's `amount`, **signed as written**                         |
| `DTPOSTED`                       | `booked`                                                           |
| `FITID`                          | `reference`, which is not promised to be unique                    |
| `NAME` or `PAYEE`/`NAME`, `MEMO` | `text`, the nonempty ones joined with a line feed                  |

Neither balance is an opening or a closing balance, and no balance is checked against the entries. Each row has `status: 'booked'`, `reversal: false`, empty `details`, no `valued` date and no `statusCode`. **`booked` is not permission to post**, and does not say that the list is complete or that its rows are unique: rows that are equal in every field are all returned.

The sign of `TRNAMT` is not changed, for bank and for card statements alike, and `TRNTYPE` never changes it. In the invented examples here money leaving the account is negative, but nothing checks that a file means it so, and ducat makes no claim about the sign convention of card statements: check it against your own account.

`TRNTYPE` must be capital letters and not `HOLD`; it is not returned. Not returned either: `BANKID`, `BRANCHID`, the account type, times of day and time zones, the list's `DTSTART` and `DTEND` (which are checked), other references and any other element.

### Values

An amount is an optional sign, digits, and optionally a dot followed by digits. No comma, grouping, exponent or space. It is read as decimal text, within the limits of the camt.053 reader: at most 18 significant digits and 5 fraction digits, not counting leading zeros and trailing fraction zeros. Its scale is the larger of the currency's exponent and the decimals counted, and zero is never negative zero. `CURDEF` is three capital letters.

A date is `YYYYMMDD`, optionally with `HHMMSS` and then optionally `.` and 1 to 3 digits, then optionally a zone `[offset]` or `[offset:name]`: an offset of at most 14 hours either way with up to 2 decimals, and a name of ASCII letters, digits, `_`, `+` and `-`. The calendar and clock are checked (year 0001 to 9999, no hour 24, no leap second). The result is the day **as written**: no time zone shifts it, and no clock or locale is used.

### Refusals

So that data is not booked wrongly or lost, these are refused **wherever they stand**, even empty and even beside the data that is read: `BANKTRANLISTP` and `STMTTRNP` (pending rows), `CORRECTFITID` and `CORRECTACTION` (corrections), `CURRENCY` and `ORIGCURRENCY` (amounts in another currency). Also refused, anywhere but its place above, is each of `STMTTRNRS`, `CCSTMTTRNRS`, `STMTRS`, `CCSTMTRS`, `CURDEF`, `BANKACCTFROM`, `CCACCTFROM`, `BANKTRANLIST`, `STMTTRN`, `TRNAMT`, `LEDGERBAL`, `AVAILBAL`, `BALAMT` and `STATUS` (the sign-on's and each response's). Other elements outside their place, known ones such as `FITID`, `DTPOSTED` or `TRNUID` among them, are skipped in the supported aggregates. This is stricter than a reader needs for files where such an element is harmless. A field that is read and stands twice, both `NAME` and `PAYEE`, elements inside a value and text between elements are refused too.

A non-string throws `TypeError`. A valid-looking but unknown currency throws `RangeError`. Everything else refused throws `SyntaxError`. Messages name a line or the statement and entry, counted from 0, a known element and a fixed reason; they repeat no identifier, value or message of the file. When a file has several faults, which one is reported is not specified. The result and everything in it are frozen. Work is linear in the length of the text, and nesting does not use the JavaScript stack.
