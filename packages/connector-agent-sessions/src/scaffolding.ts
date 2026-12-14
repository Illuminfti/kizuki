const SCAFFOLD = /^(?:system-reminder|task-notification|command-(?:name|message|args)|local-command-[a-z-]+|hook[-_]output|function_calls|environment_context|user_instructions|permissions|turn_aborted)$/i;
const TAG = /<\/?([a-z][a-z0-9_-]*)(?:\s[^<>]*)?\/?>/gi;

/** Drop paired harness-owned scaffolding tags and payloads; unfinished blocks drop the remainder. */
export function dropScaffolding(text: string): string {
  const stack: string[] = [];
  let cursor = 0, out = "";
  for (const tag of text.matchAll(TAG)) {
    const name = tag[1]!.toLowerCase();
    if (stack.length === 0) out += text.slice(cursor, tag.index);
    if (SCAFFOLD.test(name)) {
      if (tag[0].startsWith("</")) { if (stack.at(-1) === name) stack.pop(); }
      else if (!tag[0].endsWith("/>")) stack.push(name);
    } else if (stack.length === 0) out += tag[0];
    cursor = tag.index + tag[0].length;
  }
  return stack.length === 0 ? out + text.slice(cursor) : out;
}
