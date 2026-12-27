/** Read operations of a Mongo source: the one list the server's policy and the provider share. */
export const MONGO_READ_OPERATIONS: readonly string[] = [
    'find',
    'findOne',
    'aggregate',
    'countDocuments',
    'estimatedDocumentCount',
    'distinct',
];

/** Write operations of a Mongo source (refused on a read-only source). */
export const MONGO_WRITE_OPERATIONS: readonly string[] = [
    'insertOne',
    'insertMany',
    'updateOne',
    'updateMany',
    'deleteOne',
    'deleteMany',
];

/** A Mongo shell-like query, parsed. */
export type MongoQuery =
    | { kind: 'show'; what: 'collections' | 'dbs' }
    | {
          kind: 'call';
          collection: string;
          operation: string;
          args: unknown[];
          sort?: Record<string, 1 | -1>;
          skip?: number;
          limit?: number;
      };

/** Nesting deeper than this is refused, so a hostile query cannot overflow the stack. */
const MAX_DEPTH = 64;

const IDENTIFIER_START = /[A-Za-z_$]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$]/;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * A hand-written reader over the query text. It never evaluates anything: arguments are data.
 * It reads JSON extended with unquoted keys, single-quoted strings, trailing commas and the
 * constructors `ObjectId`, `ISODate`, `NumberLong` and `NumberDecimal`.
 */
class Reader {
    pos = 0;

    constructor(readonly text: string) {}

    fail(message: string, at = this.pos): never {
        throw new SyntaxError(`${message} at position ${at}`);
    }

    skipSpace(): void {
        while (this.pos < this.text.length && /\s/.test(this.text[this.pos])) this.pos++;
    }

    peek(): string | undefined {
        this.skipSpace();
        return this.text[this.pos];
    }

    eat(char: string): boolean {
        if (this.peek() === char) {
            this.pos++;
            return true;
        }
        return false;
    }

    expect(char: string): void {
        if (!this.eat(char)) this.fail(`Expected '${char}'`);
    }

    atEnd(): boolean {
        this.skipSpace();
        return this.pos >= this.text.length;
    }

    identifier(): string {
        this.skipSpace();
        const start = this.pos;
        if (!IDENTIFIER_START.test(this.text[this.pos] ?? '')) this.fail('Expected a name');
        while (this.pos < this.text.length && IDENTIFIER_PART.test(this.text[this.pos])) this.pos++;
        return this.text.slice(start, this.pos);
    }

    string(): string {
        this.skipSpace();
        const start = this.pos;
        const quote = this.text[this.pos];
        if (quote !== '"' && quote !== "'") this.fail('Expected a string');
        this.pos++;
        let out = '';
        while (this.pos < this.text.length) {
            const c = this.text[this.pos++];
            if (c === quote) return out;
            if (c === '\n') break;
            if (c !== '\\') {
                out += c;
                continue;
            }
            const e = this.text[this.pos++];
            switch (e) {
                case 'n': out += '\n'; break;
                case 't': out += '\t'; break;
                case 'r': out += '\r'; break;
                case 'b': out += '\b'; break;
                case 'f': out += '\f'; break;
                case '/': case '\\': case '"': case "'": out += e; break;
                case 'u': {
                    const hex = this.text.slice(this.pos, this.pos + 4);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('Invalid \\u escape', this.pos - 2);
                    out += String.fromCharCode(parseInt(hex, 16));
                    this.pos += 4;
                    break;
                }
                default:
                    this.fail('Invalid escape', this.pos - 2);
            }
        }
        return this.fail('Unterminated string', start);
    }

    number(): number {
        this.skipSpace();
        NUMBER.lastIndex = this.pos;
        const m = NUMBER.exec(this.text);
        if (!m) this.fail('Expected a value');
        const start = this.pos;
        this.pos += m[0].length;
        const value = Number(m[0]);
        // `1e400` reads as Infinity, which a count query or a driver would write as null
        if (!Number.isFinite(value)) this.fail('Number is out of range', start);
        return value;
    }

    value(depth: number): unknown {
        if (depth > MAX_DEPTH) this.fail('Nesting is too deep');
        const c = this.peek();
        if (c === undefined) return this.fail('Unexpected end of text');
        if (c === '{') return this.object(depth);
        if (c === '[') return this.array(depth);
        if (c === '"' || c === "'") return this.string();
        if (c === '-' || (c >= '0' && c <= '9')) return this.number();
        if (IDENTIFIER_START.test(c)) {
            const start = this.pos;
            const name = this.identifier();
            if (name === 'true') return true;
            if (name === 'false') return false;
            if (name === 'null') return null;
            if (this.peek() === '(' && CONSTRUCTORS.has(name)) return this.constructorCall(name);
            return this.fail(`Unexpected '${name}'`, start);
        }
        return this.fail(`Unexpected '${c}'`);
    }

    private constructorCall(name: string): unknown {
        this.expect('(');
        const start = this.pos;
        const arg = this.peek() === ')' ? undefined : this.value(MAX_DEPTH);
        this.expect(')');
        const isString = typeof arg === 'string';
        switch (name) {
            case 'ObjectId':
                if (!isString) this.fail('ObjectId expects a string', start);
                return { $oid: arg };
            case 'ISODate':
                if (!isString) this.fail('ISODate expects a string', start);
                return { $date: arg };
            case 'NumberDecimal':
                if (!isString) this.fail('NumberDecimal expects a string', start);
                return { $numberDecimal: arg };
            default:
                if (!isString && typeof arg !== 'number') this.fail('NumberLong expects a number or a string', start);
                return { $numberLong: String(arg) };
        }
    }

    private array(depth: number): unknown[] {
        this.expect('[');
        const items: unknown[] = [];
        while (this.peek() !== ']') {
            items.push(this.value(depth + 1));
            if (!this.eat(',')) break;
        }
        this.expect(']');
        return items;
    }

    private object(depth: number): Record<string, unknown> {
        this.expect('{');
        const out: Record<string, unknown> = {};
        while (this.peek() !== '}') {
            const c = this.peek();
            const key = c === '"' || c === "'" ? this.string() : this.identifier();
            this.expect(':');
            // defineProperty keeps a `__proto__` key an ordinary key.
            Object.defineProperty(out, key, {
                value: this.value(depth + 1),
                enumerable: true,
                writable: true,
                configurable: true,
            });
            if (!this.eat(',')) break;
        }
        this.expect('}');
        return out;
    }
}

const CONSTRUCTORS = new Set(['ObjectId', 'ISODate', 'NumberLong', 'NumberDecimal']);

/**
 * Reads relaxed JSON as data, never as code. Accepts unquoted keys, single-quoted strings,
 * trailing commas and the constructors `ObjectId`, `ISODate`, `NumberLong` and `NumberDecimal`,
 * which become extended JSON (`{ $oid }`, `{ $date }`, `{ $numberLong }`, `{ $numberDecimal }`).
 * @param text - The text to read.
 * @returns The value.
 * @throws SyntaxError naming the position, for anything else (identifiers, calls, `new`, template strings, operators).
 */
export function parseRelaxedJson(text: string): unknown {
    const reader = new Reader(text);
    const value = reader.value(0);
    if (!reader.atEnd()) reader.fail('Unexpected text after the value');
    return value;
}

const SHOW = /^show\s+(collections|dbs|databases)\s*;?\s*$/;
const COLLECTION_NAME = /^[A-Za-z0-9_.-]+$/;

/**
 * Parses a Mongo shell-like query: `show collections`, `show dbs` (also `show databases`),
 * `db.<name>.<op>(<args>)[.sort(<doc>)][.skip(<n>)][.limit(<n>)]` (the chain only after `find`) or
 * `db.getCollection('<name>').<op>(...)`. Arguments are read as data by {@link parseRelaxedJson}'s reader.
 * @param text - The query text.
 * @returns The parsed query, or `{ error }` when the text is not one of those forms.
 */
export function parseMongoQuery(text: string): MongoQuery | { error: string } {
    try {
        return parse(text);
    } catch (e) {
        if (e instanceof SyntaxError) return { error: e.message };
        throw e;
    }
}

function parse(text: string): MongoQuery {
    const show = SHOW.exec(text.trim());
    if (show) return { kind: 'show', what: show[1] === 'collections' ? 'collections' : 'dbs' };

    const r = new Reader(text);
    if (!r.eat('d') || text[r.pos] !== 'b' || text[r.pos + 1] !== '.') {
        r.fail('A query starts with db. or is show collections or show dbs', 0);
    }
    r.pos += 2;

    let collection: string;
    let operation: string;
    if (text.startsWith('getCollection(', r.pos)) {
        r.pos += 'getCollection'.length;
        r.expect('(');
        collection = r.string();
        if (!COLLECTION_NAME.test(collection)) r.fail('Collection names use letters, digits, _, - and .');
        r.expect(')');
        if (text[r.pos] !== '.') r.fail("Expected '.'");
        r.pos++;
        operation = r.identifier();
    } else {
        const start = r.pos;
        while (r.pos < text.length && /[A-Za-z0-9_.-]/.test(text[r.pos])) r.pos++;
        const dotted = text.slice(start, r.pos);
        const dot = dotted.lastIndexOf('.');
        if (dot <= 0 || text[r.pos] !== '(') r.fail('Expected db.<collection>.<operation>(...)', r.pos);
        collection = dotted.slice(0, dot);
        operation = dotted.slice(dot + 1);
        if (!/^[A-Za-z]+$/.test(operation)) r.fail(`Unexpected operation '${operation}'`, start + dot + 1);
    }
    if (!MONGO_READ_OPERATIONS.includes(operation) && !MONGO_WRITE_OPERATIONS.includes(operation)) {
        r.fail(
            `Unsupported operation: ${operation}. Supported: ${[...MONGO_READ_OPERATIONS, ...MONGO_WRITE_OPERATIONS].join(', ')}`,
        );
    }

    const args = readArguments(r);
    const query: MongoQuery = { kind: 'call', collection, operation, args };

    while (r.eat('.')) {
        const at = r.pos;
        const name = r.identifier() as 'sort' | 'skip' | 'limit';
        if (operation !== 'find') r.fail(`.${name}() is only allowed after find`, at);
        if (name !== 'sort' && name !== 'skip' && name !== 'limit') r.fail(`Unsupported call .${name}()`, at);
        if (query[name] !== undefined) r.fail(`.${name}() is given twice`, at);
        const [arg, ...rest] = readArguments(r);
        if (arg === undefined || rest.length > 0) r.fail(`.${name}() takes one argument`, at);
        if (name === 'sort') {
            const doc = arg as Record<string, unknown>;
            if (!doc || typeof doc !== 'object' || Array.isArray(doc) || Object.keys(doc).length === 0) {
                r.fail('.sort() takes a document such as {field: 1}', at);
            }
            for (const direction of Object.values(doc)) {
                if (direction !== 1 && direction !== -1) r.fail('.sort() directions are 1 or -1', at);
            }
            query.sort = doc as Record<string, 1 | -1>;
        } else {
            if (typeof arg !== 'number' || !Number.isInteger(arg) || arg < 0) {
                r.fail(`.${name}() takes a whole number of at least 0`, at);
            }
            query[name] = arg as number;
        }
    }
    r.eat(';');
    if (!r.atEnd()) r.fail('Unexpected text after the query');
    return query;
}

/** Reads `(<value>, ...)`, trailing comma allowed. */
function readArguments(r: Reader): unknown[] {
    r.expect('(');
    const args: unknown[] = [];
    while (r.peek() !== ')') {
        args.push(r.value(0));
        if (!r.eat(',')) break;
    }
    r.expect(')');
    return args;
}
