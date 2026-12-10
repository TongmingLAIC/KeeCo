/** The function library (公式 → 函数库). Each entry carries the canonical name
 *  Excel/WPS writes and a short Chinese label so the picker can be searched in
 *  either language. Signatures are advisory: the reader still finishes the
 *  arguments in the cell, so a wrong arity is never written on their behalf. */
export interface SheetFunction {
  /** The formula name, e.g. SUM. */
  name: string;
  /** Short Chinese description shown beside the name. */
  label: string;
  /** A usage hint such as `number1, [number2], …`; optional. */
  signature?: string;
}

export interface SheetFunctionCategory {
  key: string;
  label: string;
  functions: SheetFunction[];
}

/** A compact but real library: the functions a spreadsheet reader reaches for
 *  most often, grouped the way Excel's 公式 → 函数库 is grouped. */
export const SHEET_FUNCTION_CATEGORIES: SheetFunctionCategory[] = [
  {
    key: 'math',
    label: '数学与三角函数',
    functions: [
      { name: 'SUM', label: '求和', signature: 'number1, [number2], …' },
      { name: 'SUMIF', label: '条件求和', signature: 'range, criteria, [sum_range]' },
      { name: 'SUMIFS', label: '多条件求和', signature: 'sum_range, range1, criteria1, …' },
      { name: 'PRODUCT', label: '乘积', signature: 'number1, [number2], …' },
      { name: 'ABS', label: '绝对值', signature: 'number' },
      { name: 'ROUND', label: '四舍五入', signature: 'number, num_digits' },
      { name: 'ROUNDUP', label: '向上舍入', signature: 'number, num_digits' },
      { name: 'ROUNDDOWN', label: '向下舍入', signature: 'number, num_digits' },
      { name: 'INT', label: '向下取整', signature: 'number' },
      { name: 'MOD', label: '求余', signature: 'number, divisor' },
      { name: 'POWER', label: '乘幂', signature: 'number, power' },
      { name: 'SQRT', label: '平方根', signature: 'number' },
      { name: 'RAND', label: '随机数', signature: '' },
      { name: 'RANDBETWEEN', label: '区间随机数', signature: 'bottom, top' },
      { name: 'PI', label: '圆周率', signature: '' },
      { name: 'SIN', label: '正弦', signature: 'number' },
      { name: 'COS', label: '余弦', signature: 'number' },
      { name: 'TAN', label: '正切', signature: 'number' },
      { name: 'LOG', label: '对数', signature: 'number, [base]' },
      { name: 'EXP', label: '自然指数', signature: 'number' }
    ]
  },
  {
    key: 'stat',
    label: '统计',
    functions: [
      { name: 'AVERAGE', label: '平均值', signature: 'number1, [number2], …' },
      { name: 'AVERAGEIF', label: '条件平均', signature: 'range, criteria, [average_range]' },
      { name: 'COUNT', label: '计数值', signature: 'value1, [value2], …' },
      { name: 'COUNTA', label: '计数非空', signature: 'value1, [value2], …' },
      { name: 'COUNTIF', label: '条件计数', signature: 'range, criteria' },
      { name: 'COUNTIFS', label: '多条件计数', signature: 'range1, criteria1, …' },
      { name: 'MAX', label: '最大值', signature: 'number1, [number2], …' },
      { name: 'MIN', label: '最小值', signature: 'number1, [number2], …' },
      { name: 'MEDIAN', label: '中位数', signature: 'number1, [number2], …' },
      { name: 'STDEV', label: '标准差', signature: 'number1, [number2], …' },
      { name: 'LARGE', label: '第 k 大', signature: 'array, k' },
      { name: 'SMALL', label: '第 k 小', signature: 'array, k' },
      { name: 'RANK', label: '排名', signature: 'number, ref, [order]' }
    ]
  },
  {
    key: 'logical',
    label: '逻辑',
    functions: [
      { name: 'IF', label: '条件判断', signature: 'logical_test, value_if_true, [value_if_false]' },
      { name: 'IFS', label: '多条件判断', signature: 'condition1, value1, …' },
      { name: 'AND', label: '并且', signature: 'logical1, [logical2], …' },
      { name: 'OR', label: '或者', signature: 'logical1, [logical2], …' },
      { name: 'NOT', label: '取反', signature: 'logical' },
      { name: 'IFERROR', label: '错误时取值', signature: 'value, value_if_error' },
      { name: 'TRUE', label: '真', signature: '' },
      { name: 'FALSE', label: '假', signature: '' }
    ]
  },
  {
    key: 'lookup',
    label: '查找与引用',
    functions: [
      {
        name: 'VLOOKUP',
        label: '纵向查找',
        signature: 'lookup_value, table_array, col_index, [range_lookup]'
      },
      {
        name: 'HLOOKUP',
        label: '横向查找',
        signature: 'lookup_value, table_array, row_index, [range_lookup]'
      },
      {
        name: 'XLOOKUP',
        label: '交叉查找',
        signature: 'lookup_value, lookup_array, return_array, …'
      },
      { name: 'INDEX', label: '索引取值', signature: 'array, row_num, [column_num]' },
      { name: 'MATCH', label: '匹配位置', signature: 'lookup_value, lookup_array, [match_type]' },
      { name: 'LOOKUP', label: '查找', signature: 'lookup_value, lookup_vector, [result_vector]' },
      { name: 'ROW', label: '行号', signature: '[reference]' },
      { name: 'COLUMN', label: '列号', signature: '[reference]' },
      { name: 'ROWS', label: '行数', signature: 'array' },
      { name: 'COLUMNS', label: '列数', signature: 'array' },
      { name: 'INDIRECT', label: '间接引用', signature: 'ref_text, [a1]' },
      { name: 'OFFSET', label: '偏移引用', signature: 'reference, rows, cols, [height], [width]' }
    ]
  },
  {
    key: 'text',
    label: '文本',
    functions: [
      { name: 'CONCAT', label: '连接文本', signature: 'text1, [text2], …' },
      { name: 'CONCATENATE', label: '连接文本', signature: 'text1, [text2], …' },
      { name: 'TEXTJOIN', label: '按分隔符连接', signature: 'delimiter, ignore_empty, text1, …' },
      { name: 'LEFT', label: '左取字符', signature: 'text, [num_chars]' },
      { name: 'RIGHT', label: '右取字符', signature: 'text, [num_chars]' },
      { name: 'MID', label: '中间取字符', signature: 'text, start_num, num_chars' },
      { name: 'LEN', label: '文本长度', signature: 'text' },
      { name: 'TRIM', label: '去空格', signature: 'text' },
      { name: 'UPPER', label: '转大写', signature: 'text' },
      { name: 'LOWER', label: '转小写', signature: 'text' },
      { name: 'SUBSTITUTE', label: '替换文本', signature: 'text, old_text, new_text, [instance]' },
      { name: 'TEXT', label: '格式化文本', signature: 'value, format_text' },
      { name: 'VALUE', label: '转为数值', signature: 'text' }
    ]
  },
  {
    key: 'date',
    label: '日期与时间',
    functions: [
      { name: 'TODAY', label: '今天', signature: '' },
      { name: 'NOW', label: '现在', signature: '' },
      { name: 'DATE', label: '构造日期', signature: 'year, month, day' },
      { name: 'YEAR', label: '年', signature: 'serial_number' },
      { name: 'MONTH', label: '月', signature: 'serial_number' },
      { name: 'DAY', label: '日', signature: 'serial_number' },
      { name: 'HOUR', label: '时', signature: 'serial_number' },
      { name: 'MINUTE', label: '分', signature: 'serial_number' },
      { name: 'WEEKDAY', label: '星期', signature: 'serial_number, [return_type]' },
      { name: 'DAYS', label: '日期间隔', signature: 'end_date, start_date' },
      { name: 'EDATE', label: '月份偏移', signature: 'start_date, months' }
    ]
  },
  {
    key: 'info',
    label: '信息',
    functions: [
      { name: 'ISBLANK', label: '是否为空', signature: 'value' },
      { name: 'ISNUMBER', label: '是否为数字', signature: 'value' },
      { name: 'ISTEXT', label: '是否为文本', signature: 'value' },
      { name: 'ISERROR', label: '是否为错误', signature: 'value' },
      { name: 'ISNA', label: '是否为 #N/A', signature: 'value' },
      { name: 'N', label: '转数值', signature: 'value' }
    ]
  }
];

/** Every function flattened, for a search box that ignores category. */
export function sheetFunctionIndex(): SheetFunction[] {
  return SHEET_FUNCTION_CATEGORIES.flatMap((category) => category.functions);
}
