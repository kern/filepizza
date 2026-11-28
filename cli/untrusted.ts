// What the other side sends us (file names, who they are, error texts) can't be
// trusted to be plain text. Control characters in it could rewrite the screen
// of a terminal, set its title or write to its clipboard, and bidirectional
// overrides can make a file name read as something else.
//
// C0 and C1 control characters, DEL, and the bidirectional embedding,
// override and isolate characters.
// oxlint-disable-next-line no-control-regex
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/

// `text` with those characters replaced, to show to a person.
export function printable(text: string): string {
  return text.replace(new RegExp(CONTROL_CHARACTERS, 'g'), '?')
}
