/**
 * Everything the room display ever says out loud.
 *
 * This is a closed set, and that is the whole trick. A patient-facing screen
 * needs to speak two sentences, so there is no reason to run a text-to-speech
 * model on the tablet at the bedside: the phrases are rendered once, on a
 * developer's machine, by a model that can be as large and as good as we like,
 * and what ships is a few kilobytes of audio.
 *
 * That buys three things a runtime engine cannot. It sounds identical on every
 * device, instead of Siri on an iPad and a 1990s robot on a Windows stick PC.
 * It speaks instantly, with no model load. And it works with no network, on
 * hardware with no speech engine installed at all.
 *
 * Adding a line here means re-running `npm run voice`. The test suite fails if
 * a phrase exists with no audio, so the two cannot quietly drift apart.
 */

export const PHRASES = {
  sent: 'Help is coming.',
  acked: 'Someone is on the way.',
};

/**
 * Staff names are deliberately not spoken.
 *
 * A ward's staff list is a closed set too, so per-person clips would be
 * possible — but a name mispronounced by a synthesiser, announced to a
 * frightened patient, is worse than no name at all. The name is on the screen,
 * where it is spelled correctly.
 */
export const SPOKEN_PHASES = Object.keys(PHRASES);
