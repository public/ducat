// `@ducatjs/money/ledger/utxo`, as published: registers every ISO 4217 code first, as every entry
// except /fn does, then the module itself.
import '../plugins/iso.js';

export * from '../utxo.js';
export type { Output } from '../ledger.js';
