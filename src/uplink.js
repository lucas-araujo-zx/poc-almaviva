// One step is one meter frame. The playback levels are the audio actually
// headed to the headset, including the SDK fade, not the speaking/listening flag.
export const FRAME_MS = 20
export const AUDIBLE = 0.0015
export const LOUD = 0.01
export const BARGE_RATIO = 4
export const BARGE_MARGIN = 0.015
export const BARGE_FRAMES = 3
export const HANGOVER_FRAMES = 30
export const CALIBRATION_FRAMES = 6
export const MODE_HOLD_MS = 2000

export function createUplinkState() {
  return {
    echoRms: 0.004,
    bargeFrames: 0,
    hangover: 0,
    calibrating: 0,
    loud: false,
    playing: false,
  }
}

export function stepUplink(state, sample) {
  const playbackRms = Number(sample.playbackRms) || 0
  const micRms = Number(sample.micRms) || 0
  const playing = playbackRms >= AUDIBLE
  const loud = playbackRms >= LOUD
  let echoRms = state.echoRms
  let bargeFrames = state.bargeFrames
  let hangover = state.hangover
  let calibrating = state.calibrating

  if (loud && !state.loud && bargeFrames < BARGE_FRAMES) {
    calibrating = CALIBRATION_FRAMES
  }

  if (playing) {
    hangover = HANGOVER_FRAMES
  } else if (hangover > 0) {
    hangover -= 1
    calibrating = 0
  } else {
    calibrating = 0
  }

  const blocking = playing || hangover > 0
  let barging = false

  if (!sample.ingesting || !blocking) {
    bargeFrames = 0
  } else if (calibrating > 0) {
    calibrating -= 1
    bargeFrames = 0
    echoRms = Math.max(echoRms, micRms)
  } else {
    const limit = echoRms * BARGE_RATIO + BARGE_MARGIN
    if (micRms > limit) {
      bargeFrames += 1
    } else {
      bargeFrames = 0
      if (loud) {
        echoRms = micRms > echoRms
          ? echoRms * 0.5 + micRms * 0.5
          : echoRms * 0.98 + micRms * 0.02
      }
    }
    barging = bargeFrames >= BARGE_FRAMES
  }

  return {
    state: { echoRms, bargeFrames, hangover, calibrating, loud, playing },
    open: Boolean(sample.ingesting) && (!blocking || barging),
    far: blocking,
  }
}
