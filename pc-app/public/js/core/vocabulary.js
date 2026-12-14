/**
 * What each hand shape means, and how hard it is to trigger.
 *
 * Hold times are deliberately uneven. An emergency has to be fast enough to
 * be worth reaching for, but slow enough that a stretch or a sleeping hand
 * cannot send it — 1.2s of a still, deliberate open palm. Low-stakes signals
 * are given longer holds because there is no cost to making them slower and
 * every false one erodes trust in the alerts that matter.
 *
 * cooldownMs is a refractory period per gesture: after firing, that gesture
 * cannot fire again for this long, so a patient resting in the same pose does
 * not page the ward repeatedly.
 */

export const LEVELS = {
  critical: { rank: 3, label: 'Critical', colour: '#ff3b3b' },
  urgent: { rank: 2, label: 'Urgent', colour: '#ff9f2e' },
  routine: { rank: 1, label: 'Request', colour: '#3ea1ff' },
  info: { rank: 0, label: 'Reply', colour: '#34d17c' },
};

/**
 * Line drawings of each hand shape, as white-on-transparent artwork.
 *
 * Used through a CSS mask rather than as an <img>, so the alpha channel is the
 * shape and the colour comes from the page. That means one file works in light
 * and dark, and an emergency can be drawn in the emergency colour instead of
 * sitting there in plain white.
 *
 * These show the shape to *make*. On the receiving phone the icons stay
 * meaning-based (a siren, a bell) — whoever is being paged needs to know what
 * is wanted, not which fingers were used.
 */
export const GESTURE_ART = {
  open_palm: '/icons/gesture-open-palm.png',
  fist: '/icons/gesture-fist.png',
  victory: '/icons/gesture-peace.png',
  point_up: '/icons/gesture-point-up.png',
  thumb_up: '/icons/gesture-thumb-up.png',
  thumb_down: '/icons/gesture-thumb-down.png',
  ok_sign: '/icons/gesture-ok.png',
  // Pinch has no drawing: it is a dial rather than a pose, and the slider it
  // controls says more than a picture of two fingers would.
  pinch: null,
};

/** What the patient has to do with their hand, in their words. */
export const GESTURE_LABELS = {
  open_palm: 'Open palm',
  fist: 'Closed fist',
  victory: 'Two fingers',
  thumb_up: 'Thumb up',
  thumb_down: 'Thumb down',
  point_up: 'One finger up',
  ok_sign: 'OK sign',
};

/** Care mode: gestures become alerts on a paired phone. */
export const CARE_MODE = {
  id: 'care',
  name: 'Patient alerts',
  description: 'Gestures raise an alert on a paired phone or station.',
  bindings: {
    open_palm: {
      action: 'emergency',
      level: 'critical',
      title: 'EMERGENCY',
      detail: 'Patient is signalling for immediate help',
      icon: '🚨',
      holdMs: 1200,
      cooldownMs: 8000,
      // A critical alert goes out immediately, then stays retractable for a
      // few seconds. Delaying a real emergency to guard against a false one
      // is the wrong trade; letting the patient take it back is not.
      retractWindowMs: 6000,
    },
    fist: {
      action: 'pain',
      level: 'urgent',
      title: 'In pain',
      detail: 'Patient is reporting pain or distress',
      icon: '✊',
      holdMs: 1500,
      cooldownMs: 20000,
      retractWindowMs: 6000,
    },
    victory: {
      action: 'assistance',
      level: 'urgent',
      title: 'Needs a nurse',
      detail: 'Patient is asking someone to come over',
      icon: '🔔',
      holdMs: 1500,
      cooldownMs: 20000,
      retractWindowMs: 6000,
    },
    point_up: {
      action: 'request',
      level: 'routine',
      title: 'Has a request',
      detail: 'Water, bathroom, position change or similar',
      icon: '💧',
      holdMs: 1800,
      cooldownMs: 30000,
      retractWindowMs: 6000,
    },
    thumb_up: {
      action: 'yes',
      level: 'info',
      title: 'Yes / I am OK',
      detail: 'Patient answered yes, or confirmed they are comfortable',
      icon: '👍',
      holdMs: 1500,
      cooldownMs: 15000,
    },
    thumb_down: {
      action: 'no',
      level: 'info',
      title: 'No',
      detail: 'Patient answered no',
      icon: '👎',
      holdMs: 1500,
      cooldownMs: 15000,
    },
    ok_sign: {
      action: 'stand_down',
      level: 'info',
      title: 'All clear',
      detail: 'Patient is cancelling their last signal',
      icon: '👌',
      holdMs: 1600,
      cooldownMs: 15000,
      // Also pulls back anything still inside its retract window: the fastest
      // route out of a false alarm is the patient's own hand.
      standDown: true,
    },
  },
};

const MODES = { care: CARE_MODE };

/**
 * How much vocabulary a given patient is actually asked to remember.
 *
 * This is the most important clinical setting in the system, and the default
 * is one gesture.
 *
 * The reasoning: raising a hand for help is not a learned code. It is close to
 * a reflex, it survives fear, darkness and confusion, and it is produced by
 * people who have been taught nothing at all. Every other shape here IS a
 * code — there is no reason two fingers should mean "nurse" — and codes are
 * asked of exactly the population least able to hold them: post-anaesthetic,
 * delirious, medicated, frightened, or three days into a stroke. The people
 * who cannot press a call button are disproportionately the people who cannot
 * memorise a seven-symbol alphabet.
 *
 * So the full set is not the default. It is opt-in, per patient, by staff who
 * have decided this particular person can carry it. Some clearly can: someone
 * living with ALS is cognitively intact, highly motivated, and will practise,
 * because this is their voice rather than their call bell. Prescribing them a
 * single gesture would be its own kind of failure.
 *
 * Device mode is unaffected — a surgeon using this daily is exactly the user
 * for whom memorised shortcuts are appropriate.
 */
export const VOCABULARIES = {
  simple: {
    id: 'simple',
    name: 'One gesture',
    summary: 'Raise a hand for help. Nothing to memorise.',
    detail: 'Best for most patients: acute wards, after surgery, dementia, anyone confused or frightened.',
    gestures: ['open_palm'],
  },
  basic: {
    id: 'basic',
    name: 'Three gestures',
    summary: 'Help, pain, and a way to say it was a mistake.',
    detail: 'For a patient who is alert and settled, and has been shown the three shapes.',
    gestures: ['open_palm', 'fist', 'ok_sign'],
  },
  full: {
    id: 'full',
    name: 'Everything',
    summary: 'All seven shapes.',
    detail: 'For long-term users who rely on this to communicate and have practised it — not for a new admission.',
    gestures: Object.keys(CARE_MODE.bindings),
  },
};

export const DEFAULT_VOCABULARY = 'simple';

export function vocabularyById(id) {
  return VOCABULARIES[id] || VOCABULARIES[DEFAULT_VOCABULARY];
}

/**
 * Whether a gesture is live for this patient.
 *
 * Device mode ignores the setting entirely; it is a different user with a
 * different problem.
 */
export function gestureEnabled(modeId, vocabularyId, gesture) {
  if (modeId !== 'care') return true;
  return vocabularyById(vocabularyId).gestures.includes(gesture);
}

export function modeById(id) {
  return MODES[id] || CARE_MODE;
}

export function bindingsFor(modeId) {
  return modeById(modeId).bindings;
}

/**
 * Ordered for display: loudest first in care mode, natural order otherwise.
 *
 * Filtered by the patient's vocabulary, so the legend never advertises a
 * gesture that would not fire — being shown a shape that does nothing is
 * worse than not being shown it at all.
 */
export function orderedBindings(modeId, vocabularyId) {
  const bindings = bindingsFor(modeId);
  let entries = Object.entries(bindings);
  if (modeId !== 'care') return entries;
  if (vocabularyId) {
    entries = entries.filter(([gesture]) => gestureEnabled(modeId, vocabularyId, gesture));
  }
  return entries.sort((a, b) => (LEVELS[b[1].level]?.rank ?? 0) - (LEVELS[a[1].level]?.rank ?? 0));
}
