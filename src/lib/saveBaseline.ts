import type { CustomDictEntry, Song } from '../types'

// Match JSON on the wire: object key order is incidental, array order is not.
function canonical(value: unknown) {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item)
}

export function sameSongBase(base: Song | undefined, remote: Song | undefined): boolean {
  if (!base || !remote) return base === remote

  // Song PUT preserves the stored share token and audio, but overwrites all other content.
  const { shareToken: _oldToken, audioTracks: oldAudio, comments: old, updatedAt: before, ...original } = base
  const { shareToken: _newToken, audioTracks: newAudio, comments: current, updatedAt: after, ...latest } = remote
  if (current.length < old.length || canonical(original) !== canonical(latest)) return false
  if (canonical(old) !== canonical(current.slice(0, old.length))) return false

  // Only /share appends unscoped, unedited comments. mergeComments needs unique unseen IDs.
  const ids = new Set(old.map(comment => comment.id))
  for (const comment of current.slice(old.length)) {
    if (ids.has(comment.id) || comment.status !== 'open' || comment.authorUserId !== undefined ||
      comment.targetMemberIds !== undefined || comment.assignVersionId !== undefined || comment.updatedAt !== undefined) return false
    ids.add(comment.id)
  }

  // Audio writes touch the song; a guest append sets its timestamp to the comment's creation time.
  return before === after || canonical(oldAudio) !== canonical(newAudio) ||
    (current.length > old.length && current.at(-1)?.createdAt === after)
}

export function sameDictBase(base: CustomDictEntry[], remote: CustomDictEntry[]): boolean {
  return canonical(base) === canonical(remote)
}
