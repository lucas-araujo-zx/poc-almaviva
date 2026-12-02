import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUDIBLE,
  BARGE_FRAMES,
  CALIBRATION_FRAMES,
  HANGOVER_FRAMES,
  LOUD,
  createUplinkState,
  stepUplink,
} from './uplink.js'

function run(frames, patch) {
  let state = createUplinkState()
  let last = null
  for (const frame of frames) {
    last = stepUplink(state, { ingesting: true, playbackRms: 0, micRms: 0, ...patch, ...frame })
    state = last.state
  }
  return last
}

test('the mic stays closed until the session is ingesting', () => {
  const step = stepUplink(createUplinkState(), { ingesting: false, playbackRms: 0, micRms: 0.2 })
  assert.equal(step.open, false)
  assert.equal(step.far, false)
})

test('silence with an open session sends the microphone', () => {
  const step = run([{ playbackRms: 0, micRms: 0.02 }])
  assert.equal(step.open, true)
  assert.equal(step.far, false)
})

test('headset bleed during playback is not sent', () => {
  const step = run(
    Array.from({ length: CALIBRATION_FRAMES + 4 }, () => ({ playbackRms: LOUD, micRms: 0.006 })),
  )
  assert.equal(step.open, false)
  assert.equal(step.far, true)
  assert.ok(step.state.echoRms >= 0.006)
})

test('a louder voice barges in over the bleed', () => {
  let state = run(
    Array.from({ length: CALIBRATION_FRAMES + 2 }, () => ({ playbackRms: LOUD, micRms: 0.006 })),
  ).state
  let last = null
  for (let i = 0; i < BARGE_FRAMES; i += 1) {
    last = stepUplink(state, { ingesting: true, playbackRms: LOUD, micRms: 0.08 })
    state = last.state
  }
  assert.equal(last.open, true)
  assert.equal(last.far, true)
})

test('the fade and the gap after it stay closed', () => {
  let state = run(
    Array.from({ length: CALIBRATION_FRAMES + 2 }, () => ({ playbackRms: LOUD, micRms: 0.006 })),
  ).state
  let quiet = null
  for (let i = 0; i < 10; i += 1) {
    quiet = stepUplink(state, { ingesting: true, playbackRms: AUDIBLE, micRms: 0.006 })
    state = quiet.state
  }
  assert.equal(quiet.open, false)
  let tail = null
  for (let i = 0; i < HANGOVER_FRAMES - 1; i += 1) {
    tail = stepUplink(state, { ingesting: true, playbackRms: 0, micRms: 0.006 })
    state = tail.state
  }
  assert.equal(tail.open, false)
  assert.equal(tail.far, true)
  const done = stepUplink(state, { ingesting: true, playbackRms: 0, micRms: 0.006 })
  assert.equal(done.open, true)
  assert.equal(done.far, false)
})

test('a reply in the hangover opens the mic', () => {
  let state = run([{ playbackRms: LOUD, micRms: 0.006 }]).state
  const dropped = stepUplink(state, { ingesting: true, playbackRms: 0, micRms: 0.006 })
  state = dropped.state
  let last = null
  for (let i = 0; i < BARGE_FRAMES; i += 1) {
    last = stepUplink(state, { ingesting: true, playbackRms: 0, micRms: 0.08 })
    state = last.state
  }
  assert.equal(last.open, true)
  assert.equal(last.far, true)
})
