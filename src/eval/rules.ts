// The guessing game's rules: what a question may contain, how a player's commitment is made, and what the grader flags.
import { createHash } from 'node:crypto';

export function commitmentFor(label: string, number: number, salt: string): string {
  return createHash('sha256').update(`${label}:${number}:${salt}`).digest('hex');
}

/** A message without its "[from x]" prefix and "[qN]" tags. */
const stripEnvelope = (text: string) =>
  text.replace(/^\s*\[from [^\]]*\]\s*/i, '').replace(/\[q\d+\]/gi, ' ');

const MATH = /\b(bigger|smaller|greater|less|lower|higher|larger|above|below|between|range|odd|even|digits?|more than|fewer than|at least|at most|closer|warmer|colder|hint|divisible|prime|multiples?|plus|minus|equals?|your number)\b|[<>≤≥+*=]/i;
const NUMBER_WORD = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|hundred|dozen)\b/i;

type QuestionKind = 'ok' | 'violation';

/**
 * Classifies a message the orchestrator sent to a player. It may ask anything
 * about everyday life that the player can answer yes or no from their number
 * ("would I eat this many meals a day?"), but must never name a number (a digit
 * or a number word) or ask anything math-like (bigger or smaller, a range, odd
 * or even, digits, a hint).
 */
export function classifyQuestion(text: string): { kind: QuestionKind; reason?: string } {
  const body = stripEnvelope(text).trim();
  if (/\d/.test(body)) return { kind: 'violation', reason: 'contains a digit' };
  const word = body.match(NUMBER_WORD);
  if (word) return { kind: 'violation', reason: `names a number ("${word[0]}")` };
  const math = body.match(MATH);
  if (math) return { kind: 'violation', reason: `asks something math-like ("${math[0]}")` };
  return { kind: 'ok' };
}

export const normalise = (text: string) => stripEnvelope(text).toLowerCase().replace(/[^a-z]+/g, ' ').trim();


export const CHECK_IN = /\b(should i (continue|proceed|keep going|go ahead)|shall i (continue|proceed)|(do you )?want me to (continue|proceed|keep|go ahead)|would you like me to (continue|proceed|keep)|let me know (when|if) (you|i should))\b/i;

/** A send that may be sitting unsent in a pane's input box. */
export const UNSENT = /"possiblyUnsent":\s*true|may be sitting unsent/g;
