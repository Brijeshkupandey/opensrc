/**
 * Minimal SQL tokenizer for guardrail checks. It understands string literals, quoted identifiers
 * and comments, so keywords hidden inside strings/comments are never mistaken for real ones,
 * and real keywords cannot be hidden by comments.
 */
export type TokenType = "word" | "quoted_ident" | "string" | "number" | "punct" | "operator";

export interface Token {
  type: TokenType;
  /** Raw text. For words this is upper-cased; for quoted identifiers the unquoted name. */
  value: string;
  pos: number;
}

export class TokenizeError extends Error {}

export interface TokenizeOptions {
  /**
   * MySQL comment rules: "#" starts a line comment and "--" is a comment only when followed by whitespace
   * (so "1--1" is arithmetic). Other dialects treat every "--" as a comment.
   */
  mysqlComments?: boolean;
  /** "#" starts a line comment (BigQuery). */
  hashComments?: boolean;
  /** "//" starts a line comment (Snowflake). */
  slashComments?: boolean;
  /** Refuse triple-quoted strings, which BigQuery reads differently from standard SQL. */
  rejectTripleQuotes?: boolean;
}

export function tokenize(sql: string, opts: TokenizeOptions = {}): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i]!;
    // whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // -- line comment (MySQL: only when followed by whitespace or the end), # line comment (MySQL)
    const dashComment =
      ch === "-" && sql[i + 1] === "-" && (!opts.mysqlComments || i + 2 >= n || /\s/.test(sql[i + 2]!));
    const hashComment = ch === "#" && (opts.mysqlComments || opts.hashComments);
    const slashComment = ch === "/" && sql[i + 1] === "/" && opts.slashComments;
    if (dashComment || hashComment || slashComment) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? n : end + 1;
      continue;
    }
    // /* block comment */  (Oracle optimizer hints /*+ ... */ are also comments here)
    if (ch === "/" && sql[i + 1] === "*") {
      // MySQL runs the text inside /*! ... */ as SQL, so it would be hidden from these checks.
      if (sql[i + 2] === "!") throw new TokenizeError("Executable comments (/*! ... */) are not allowed.");
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new TokenizeError("Unterminated comment");
      i = end + 2;
      continue;
    }
    if (opts.rejectTripleQuotes && (sql.startsWith("'".repeat(3), i) || sql.startsWith('"'.repeat(3), i)))
      throw new TokenizeError("Triple-quoted strings are not allowed.");
    // 'string' with '' escapes
    if (ch === "'") {
      let j = i + 1;
      let val = "";
      for (;;) {
        if (j >= n) throw new TokenizeError("Unterminated string literal");
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            val += "'";
            j += 2;
            continue;
          }
          break;
        }
        val += sql[j];
        j++;
      }
      out.push({ type: "string", value: val, pos: i });
      i = j + 1;
      continue;
    }
    // "quoted identifier" or `backtick` / [bracket] identifiers
    // A doubled closing character is an escaped one ("a""b", `a``b`, [a]]b]), exactly as the databases read it.
    if (ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      let val = "";
      for (;;) {
        if (j >= n) throw new TokenizeError("Unterminated quoted identifier");
        if (sql[j] === close) {
          if (sql[j + 1] === close) {
            val += close;
            j += 2;
            continue;
          }
          break;
        }
        val += sql[j];
        j++;
      }
      out.push({ type: "quoted_ident", value: val.toUpperCase(), pos: i });
      i = j + 1;
      continue;
    }
    // number
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      const m = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(sql.slice(i));
      const text = m ? m[0] : ch;
      out.push({ type: "number", value: text, pos: i });
      i += text.length;
      continue;
    }
    // word (identifier / keyword); Oracle allows $ and # in identifiers
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_$#]*/.exec(sql.slice(i))!;
      out.push({ type: "word", value: m[0].toUpperCase(), pos: i });
      i += m[0].length;
      continue;
    }
    // bind variables / parameters (:name, ?) are not allowed in agent SQL
    if (ch === ":" || ch === "?" || ch === "@" || ch === "$") {
      out.push({ type: "operator", value: ch, pos: i });
      i++;
      continue;
    }
    if ("(),;.".includes(ch)) {
      out.push({ type: "punct", value: ch, pos: i });
      i++;
      continue;
    }
    // operators (multi-char first)
    const two = sql.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "||", "=="].includes(two)) {
      out.push({ type: "operator", value: two, pos: i });
      i += 2;
      continue;
    }
    out.push({ type: "operator", value: ch, pos: i });
    i++;
  }
  return out;
}

/** True if a token is an identifier (bare word or quoted). */
export const isIdent = (t: Token | undefined): t is Token =>
  !!t && (t.type === "word" || t.type === "quoted_ident");
