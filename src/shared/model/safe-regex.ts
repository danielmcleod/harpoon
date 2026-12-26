// Regular expressions that cannot hang the app. JavaScript's engine backtracks, so a short pattern from a shared
// project or the AI (`.*.*.*x`, `(a?a?)*b`) can take minutes on one description. This one tracks every place the
// pattern can be at once instead, so its time only grows with pattern × text. It answers "does it match?" for the usual
// syntax, ignoring case; look-around and back-references cannot be matched this way and are refused.

type Test = (c: string) => boolean
type Where = 'start' | 'end' | 'word' | 'notWord'
type Part =
  | { k: 'char'; test: Test }
  | { k: 'at'; where: Where }
  | { k: 'cat'; items: Part[] }
  | { k: 'alt'; items: Part[] }
  | { k: 'rep'; item: Part; min: number; max: number }

type Instr =
  | { k: 'char'; test: Test }
  | { k: 'at'; where: Where }
  | { k: 'split'; to: number[] }
  | { k: 'match' }

export const PATTERN_MAX = 200
/** Answers remembered per pattern. */
const RESULTS_MAX = 1000
/** Counted repetitions are written out, so `(x{99}){99}` would grow without a limit. */
const PROGRAM_MAX = 600
/** Writing out a repeated nothing (`(((){99}){99}){99}`) adds no instructions, so the steps are counted too. */
const COMPILE_STEPS_MAX = PROGRAM_MAX * 4

/** How much matching one job may still do (places tried): many long texts against a large pattern add up. */
export interface MatchWork {
  left: number
}
/** Thrown when a job's `MatchWork` is used up. */
export class MatchLimitError extends Error {}

/** Why a pattern cannot be used, worded to follow "The pattern …". */
export class PatternError extends Error {}

const isDigit: Test = (c) => c >= '0' && c <= '9'
const isWord: Test = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || isDigit(c) || c === '_'
const isSpace: Test = (c) => /\s/.test(c)
const isNewline: Test = (c) => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029'

/** The character as the `i` flag compares it: upper case, when that is one character and stays outside ASCII. */
function canon(c: string): string {
  const u = c.toUpperCase()
  return u.length !== 1 || (c > '\x7f' && u <= '\x7f') ? c : u
}

const anyCase =
  (test: Test): Test =>
  (c) => {
    if (test(c)) return true
    const u = canon(c)
    if (u !== c && test(u)) return true
    const l = c.toLowerCase()
    return l !== c && l.length === 1 && canon(l) === u && test(l)
  }

/** A `[…]` with many entries is searched once per character, not at every place that uses it. */
const remembered = (test: Test): Test => {
  const known = new Map<string, boolean>()
  return (c) => {
    let is = known.get(c)
    if (is === undefined) known.set(c, (is = test(c)))
    return is
  }
}

const literal = (ch: string): Test => {
  const want = canon(ch)
  return (c) => canon(c) === want
}

class Parser {
  readonly #p: string
  #i = 0

  constructor(p: string) {
    this.#p = p
  }

  parse(): Part {
    const out = this.#alternatives()
    if (this.#i < this.#p.length) throw new PatternError('is not a valid regular expression')
    return out
  }

  #alternatives(): Part {
    const items = [this.#sequence()]
    while (this.#p[this.#i] === '|') {
      this.#i++
      items.push(this.#sequence())
    }
    return items.length === 1 && items[0] !== undefined ? items[0] : { k: 'alt', items }
  }

  #sequence(): Part {
    const items: Part[] = []
    while (this.#i < this.#p.length && this.#p[this.#i] !== '|' && this.#p[this.#i] !== ')') items.push(this.#repeated(this.#atom()))
    return { k: 'cat', items }
  }

  #repeated(item: Part): Part {
    const rest = this.#p.slice(this.#i)
    const m = /^(?:[*+?]|\{(\d+)(,(\d*))?\})/.exec(rest)
    if (m === null) return item
    // A trailing `?` (as few as possible) changes what is captured, not whether it matches.
    this.#i += m[0].length + (rest[m[0].length] === '?' ? 1 : 0)
    if (m[0] === '*') return { k: 'rep', item, min: 0, max: Infinity }
    if (m[0] === '+') return { k: 'rep', item, min: 1, max: Infinity }
    if (m[0] === '?') return { k: 'rep', item, min: 0, max: 1 }
    const min = Number(m[1])
    return { k: 'rep', item, min, max: m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3]) }
  }

  #atom(): Part {
    const ch = this.#p[this.#i++] as string
    if (ch === '(') {
      if (this.#p[this.#i] === '?') {
        const open = /^\?(?::|<[^=!>][^>]*>)/.exec(this.#p.slice(this.#i))
        if (open === null) throw new PatternError('uses look-around, which rules do not support (use "not" conditions)')
        this.#i += open[0].length
      }
      const inner = this.#alternatives()
      this.#i++
      return inner
    }
    if (ch === '[') return { k: 'char', test: this.#set() }
    if (ch === '.') return { k: 'char', test: (c) => !isNewline(c) }
    if (ch === '^') return { k: 'at', where: 'start' }
    if (ch === '$') return { k: 'at', where: 'end' }
    if (ch !== '\\') return { k: 'char', test: literal(ch) }
    if (this.#p[this.#i] === 'b' || this.#p[this.#i] === 'B') return { k: 'at', where: this.#p[this.#i++] === 'b' ? 'word' : 'notWord' }
    const e = this.#escape()
    return { k: 'char', test: typeof e === 'string' ? literal(e) : anyCase(e) }
  }

  /** After a `\`: a character, or a class like `\d`. */
  #escape(): string | Test {
    const ch = this.#p[this.#i++] as string
    if (ch === 'd') return isDigit
    if (ch === 'D') return (c) => !isDigit(c)
    if (ch === 'w') return isWord
    if (ch === 'W') return (c) => !isWord(c)
    if (ch === 's') return isSpace
    if (ch === 'S') return (c) => !isSpace(c)
    if (ch === 'n') return '\n'
    if (ch === 'r') return '\r'
    if (ch === 't') return '\t'
    if (ch === 'v') return '\v'
    if (ch === 'f') return '\f'
    if (/[0-9k]/.test(ch)) throw new PatternError('uses back-references')
    if (ch === 'c') throw new PatternError('uses a control escape, which rules do not support')
    const hex = ch === 'x' ? /^[0-9a-f]{2}/i.exec(this.#p.slice(this.#i)) : ch === 'u' ? /^[0-9a-f]{4}/i.exec(this.#p.slice(this.#i)) : null
    if (hex === null) return ch
    this.#i += hex[0].length
    return String.fromCharCode(parseInt(hex[0], 16))
  }

  #set(): Test {
    const negated = this.#p[this.#i] === '^'
    if (negated) this.#i++
    const tests: Test[] = []
    const one = (): string | Test => {
      const ch = this.#p[this.#i++] as string
      if (ch !== '\\') return ch
      if (this.#p[this.#i] !== 'b') return this.#escape()
      this.#i++
      return '\b'
    }
    while (this.#i < this.#p.length && this.#p[this.#i] !== ']') {
      const from = one()
      if (this.#p[this.#i] === '-' && this.#i + 1 < this.#p.length && this.#p[this.#i + 1] !== ']') {
        this.#i++
        const to = one()
        if (typeof from === 'string' && typeof to === 'string') tests.push((c) => c >= from && c <= to)
        else for (const x of [from, '-', to]) tests.push(typeof x === 'string' ? (c) => c === x : x)
      } else tests.push(typeof from === 'string' ? (c) => c === from : from)
    }
    this.#i++
    const has = anyCase((c) => tests.some((t) => t(c)))
    return remembered(negated ? (c) => !has(c) : has)
  }
}

function compile(root: Part): Instr[] {
  const prog: Instr[] = []
  const push = (i: Instr): number => {
    if (prog.length >= PROGRAM_MAX) throw new PatternError('repeats too much')
    return prog.push(i) - 1
  }
  let steps = 0
  const emit = (p: Part): void => {
    if (++steps > COMPILE_STEPS_MAX) throw new PatternError('repeats too much')
    if (p.k === 'char' || p.k === 'at') push(p)
    else if (p.k === 'cat') p.items.forEach(emit)
    else if (p.k === 'alt') {
      const split: number[] = []
      push({ k: 'split', to: split })
      const ends: number[][] = []
      for (const x of p.items) {
        split.push(prog.length)
        emit(x)
        const end: number[] = []
        push({ k: 'split', to: end })
        ends.push(end)
      }
      for (const e of ends) e.push(prog.length)
    } else {
      if (p.min > PROGRAM_MAX || (p.max !== Infinity && p.max > PROGRAM_MAX)) throw new PatternError('repeats too much')
      for (let i = 0; i < p.min; i++) emit(p.item)
      if (p.max === Infinity) {
        const to: number[] = []
        const at = push({ k: 'split', to })
        to.push(prog.length)
        emit(p.item)
        push({ k: 'split', to: [at] })
        to.push(prog.length)
      } else {
        const outs: number[][] = []
        for (let i = p.min; i < p.max; i++) {
          const to: number[] = []
          push({ k: 'split', to })
          to.push(prog.length)
          emit(p.item)
          outs.push(to)
        }
        for (const to of outs) to.push(prog.length)
      }
    }
  }
  emit(root)
  push({ k: 'match' })
  return prog
}

function run(prog: readonly Instr[], text: string, work?: MatchWork): boolean {
  const seen = new Int32Array(prog.length).fill(-1)
  const wordAt = (i: number): boolean => i >= 0 && i < text.length && isWord(text[i] as string)
  const holds = (w: Where, i: number): boolean =>
    w === 'start' ? i === 0 : w === 'end' ? i === text.length : (wordAt(i - 1) !== wordAt(i)) === (w === 'word')
  let cur: number[] = []
  for (let i = 0; ; i++) {
    // Every place reachable from here without reading a character; a match may also start here.
    const stack = [...cur, 0]
    const chars: number[] = []
    while (stack.length > 0) {
      const pc = stack.pop() as number
      if (work !== undefined && --work.left < 0) throw new MatchLimitError('too much matching')
      if (seen[pc] === i) continue
      seen[pc] = i
      const x = prog[pc] as Instr
      if (x.k === 'match') return true
      if (x.k === 'char') chars.push(pc)
      else if (x.k === 'split') stack.push(...x.to)
      else if (holds(x.where, i)) stack.push(pc + 1)
    }
    if (i >= text.length) return false
    const c = text[i] as string
    cur = chars.filter((pc) => (prog[pc] as Extract<Instr, { k: 'char' }>).test(c)).map((pc) => pc + 1)
  }
}

type Matcher = (text: string, work?: MatchWork) => boolean
const cache = new Map<string, Matcher | PatternError>()

function matcher(p: string): Matcher | PatternError {
  const known = cache.get(p)
  if (known !== undefined) return known
  let out: Matcher | PatternError
  try {
    if (p.length > PATTERN_MAX) throw new PatternError(`is longer than ${PATTERN_MAX} characters`)
    try {
      new RegExp(p)
    } catch {
      throw new PatternError('is not a valid regular expression')
    }
    const prog = compile(new Parser(p).parse())
    // The rules run again on every edit, mostly over the same texts.
    const known = new Map<string, boolean>()
    out = (text, work) => {
      const before = known.get(text)
      if (before !== undefined) return before
      const found = run(prog, text, work)
      if (known.size >= RESULTS_MAX) known.clear()
      known.set(text, found)
      return found
    }
  } catch (err) {
    if (!(err instanceof PatternError)) throw err
    out = err
  }
  if (cache.size > 200) cache.clear()
  cache.set(p, out)
  return out
}

/** Why this pattern cannot be used, or null. */
export function patternProblem(p: string): string | null {
  const m = matcher(p)
  return m instanceof PatternError ? m.message : null
}

/**
 * Whether the pattern is found in the text, ignoring case. A pattern that cannot be used matches nothing. With `work`,
 * throws a MatchLimitError once that is used up.
 */
export function patternMatches(p: string, text: string, work?: MatchWork): boolean {
  const m = matcher(p)
  return m instanceof PatternError ? false : m(text, work)
}
