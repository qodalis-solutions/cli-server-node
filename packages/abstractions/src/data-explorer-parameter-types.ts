/**
 * Exact numeric parameters. A JSON number is a double, so a client sends an integer beyond 2^53 or a decimal with more
 * than 15 significant digits as a JSON string. Without a type the server cannot tell such a string from text, and the
 * database would compare it as text or as a floating point number (MySQL compares a string with a number as doubles).
 * The request therefore names the type of a parameter (`parameterTypes`), and the value of a numeric one is bound as an
 * exact numeric of the source's database, never as a JavaScript number.
 */

/** The types a parameter can name. Only `integer`, `decimal` and `number` change how a string value is bound. */
export const DATA_EXPLORER_PARAMETER_TYPES = ['text', 'integer', 'decimal', 'number', 'boolean', 'date', 'datetime', 'null', 'json'] as const;
export type DataExplorerParameterType = (typeof DATA_EXPLORER_PARAMETER_TYPES)[number];

/** Whether a name is one of the parameter types. */
export function isParameterType(value: unknown): value is DataExplorerParameterType {
    return typeof value === 'string' && (DATA_EXPLORER_PARAMETER_TYPES as readonly string[]).includes(value);
}

/** A numeric literal the binder writes as an exact numeric of its database (made by {@link exactNumericParameters}). */
export class ExactNumeric {
    constructor(
        /** The literal: optional sign, digits, optional fraction; no exponent. */
        readonly text: string,
        /** The type the request named: a whole number (`integer`) or not. */
        readonly integer: boolean,
    ) {}

    /** Digits after the decimal point. */
    get scale(): number {
        const dot = this.text.indexOf('.');
        return dot < 0 ? 0 : this.text.length - dot - 1;
    }

    /** Digits before the decimal point (leading zeros left out). */
    get integerDigits(): number {
        const whole = this.text.replace(/^[+-]/, '').split('.')[0].replace(/^0+/, '');
        return whole.length;
    }

    /** Whether the whole number fits a signed 64-bit integer. */
    get fitsInt64(): boolean {
        return this.scale === 0 && BigInt(this.text) >= -(2n ** 63n) && BigInt(this.text) < 2n ** 63n;
    }
}

const INTEGER_LITERAL = /^[+-]?\d+$/;
const DECIMAL_LITERAL = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;

/** The numeric types. */
const NUMERIC = new Set(['integer', 'decimal', 'number']);

/** A parameter whose type and value do not agree (`code: 'invalid_parameter'`). */
export class InvalidParameterError extends Error {
    readonly code = 'invalid_parameter';
    constructor(readonly parameter: string, reason: string) {
        super(`Invalid parameter @${parameter}: ${reason}`);
        this.name = 'InvalidParameterError';
    }
}

/** The most digits an exact numeric of each database holds (`undefined`: no limit this server checks). */
const PRECISION: Record<string, number> = { mssql: 38, mysql: 65 };

function checkRange(name: string, exact: ExactNumeric, dialect: string | undefined): void {
    const precision = dialect ? PRECISION[dialect] : undefined;
    if (dialect === 'mysql') {
        // CAST(? AS DECIMAL(65,s)) with s the digits after the point, at most 30: more is refused, never cut (exact or refused)
        if (exact.scale > 30) throw new InvalidParameterError(name, `${exact.scale} digits after the decimal point do not fit the 30 of a MySQL DECIMAL`);
        const scale = exact.scale;
        if (exact.integerDigits > 65 - scale) throw new InvalidParameterError(name, `${exact.integerDigits} integer digits do not fit the 65 digits of a MySQL DECIMAL`);
    } else if (precision !== undefined && exact.integerDigits + exact.scale > precision) {
        throw new InvalidParameterError(name, `${exact.integerDigits + exact.scale} digits do not fit the ${precision} digits of a SQL Server decimal`);
    }
    if (dialect === 'sqlite' && exact.scale === 0 && !exact.fitsInt64) throw new InvalidParameterError(name, 'the integer does not fit 64 bits (SQLite integers are signed 64-bit)');
}

function convert(name: string, type: string, value: unknown, dialect: string | undefined): unknown {
    if (Array.isArray(value)) return value.map((item) => convert(name, type, item, dialect));
    // A JSON number is already what the client could write: it is bound as it is
    if (typeof value !== 'string') return value;
    const text = value.trim();
    if (!(type === 'integer' ? INTEGER_LITERAL : DECIMAL_LITERAL).test(text)) {
        throw new InvalidParameterError(name, `"${value.length > 40 ? `${value.slice(0, 40)}...` : value}" is not a valid ${type === 'integer' ? 'integer' : 'number'} (digits with an optional sign${type === 'integer' ? '' : ' and decimal point'}, no exponent)`);
    }
    const exact = new ExactNumeric(text, type === 'integer');
    checkRange(name, exact, dialect);
    if (dialect === 'sqlite') {
        // better-sqlite3 binds a BigInt as an INTEGER; a decimal stays text (SQLite has no exact decimal: a column with numeric affinity converts it to a double)
        return exact.scale === 0 && exact.fitsInt64 ? BigInt(text) : text;
    }
    return dialect === 'postgres' || dialect === 'mysql' || dialect === 'mssql' ? exact : text;
}

/**
 * The request's parameters with every numeric-typed string made exact for the source's database: an {@link ExactNumeric}
 * (the binder casts its placeholder: PostgreSQL `$n::int8` or `::numeric`, MySQL `CAST(? AS SIGNED)` or `DECIMAL(65,s)`, SQL Server
 * `CAST(@p AS bigint)` or `decimal(38,s)`) or, for SQLite, a BigInt (integers) or the text (decimals, a documented limit). Values
 * that are not strings, and parameters of any other type, are returned as they are.
 * @throws {InvalidParameterError} A numeric type whose value is not a valid literal, or does not fit the database's numeric.
 */
export function exactNumericParameters(
    parameters: Record<string, unknown>,
    types: Record<string, string> | undefined,
    dialect: string | undefined,
): Record<string, unknown> {
    if (!types) return parameters;
    const out: Record<string, unknown> = { ...parameters };
    for (const [name, type] of Object.entries(types)) {
        if (NUMERIC.has(type) && Object.prototype.hasOwnProperty.call(parameters, name)) out[name] = convert(name, type, parameters[name], dialect);
    }
    return out;
}
