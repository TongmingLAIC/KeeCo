/** Discovery excludes original-app observations until KeeCo accepts an input. */
export const listedSessionSql = '(s.external_history=0 OR s.next_input_seq>1)';
