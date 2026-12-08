/** Discovery excludes original-app observations until KeeCo accepts an input. */
export const listedSessionSql = '(NOT s.external_history OR s.next_input_seq>1)';
