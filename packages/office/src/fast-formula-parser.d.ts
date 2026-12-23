declare module 'fast-formula-parser' {
  interface CellReference {
    row: number;
    col: number;
    sheet?: string;
  }
  interface RangeReference {
    from: CellReference;
    to: CellReference;
    sheet?: string;
  }
  /** First argument of the functions the parser calls with its context, such as IF. */
  export interface ParserContext {
    utils: { extractRefValue(value: unknown): { val: unknown } };
  }
  /** Overrides receive the arguments alone or the context first; `never` admits both. */
  export type ParserFunction = (...parameters: never[]) => unknown;
  export default class FormulaParser {
    /** The effective table, including the library functions an override does not replace. */
    functions: Record<string, ParserFunction>;
    /** Functions receiving parser context and unresolved references (IF/SUMIF by default). */
    funsNeedContextAndNoDataRetrieve: string[];
    constructor(options: {
      functions?: Record<string, ParserFunction>;
      onCell: (reference: CellReference) => unknown;
      onRange: (reference: RangeReference) => unknown[][];
      onVariable: () => never;
    });
    parse(formula: string, position: CellReference): unknown;
    static Types: { NUMBER: number; BOOLEAN: number };
    static FormulaError: { VALUE: Error; REF: Error; NA: Error };
    static FormulaHelpers: {
      accept(value: unknown, type?: number): unknown;
      retrieveRanges(context: ParserContext, range: unknown, sumRange: unknown): unknown[][][];
      retrieveArg(context: ParserContext, value: unknown): { value: unknown; isArray: boolean };
      flattenParams(
        parameters: unknown[],
        valueType: number,
        allowUnion: boolean,
        hook: (value: unknown) => void
      ): void;
    };
    static SSF: {
      format(
        format: string | number,
        value: string | number | boolean,
        options?: { date1904?: boolean }
      ): string;
      is_date(format: string): boolean;
      get_table(): Record<number, string>;
    };
  }
}
