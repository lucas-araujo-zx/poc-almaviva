import { Alkove, createAgentInput } from 'alkove'
import { FRAME_MS, LOUD, MODE_HOLD_MS, createUplinkState, stepUplink } from './uplink.js'

const modeListeners = new Set()

let installed = false
let originalGetUserMedia = null
let context = null
let originalConnect = null
let current = null
let pending = null
let speaking = false
let modeReleaseAt = 0
let configured = false
let ingesting = false
let gatedTrack = null
let playbackAnalyser = null
let playbackBuf = null
let playbackAttached = false
let micSource = null
let micAnalyser = null
let micBuf = null
let gateGain = null
let gateOpen = null
let farOn = null
let meterTimer = null
let uplinkState = createUplinkState()

export function isElevenLabsCapture(constraints) {
  const audio = constraints?.audio
  if (!audio || typeof audio !== 'object') {
    return false
  }
  // The SDK marks its own capture with voiceIsolation. Alkove opens the raw
  // microphone with that flag off, so the two calls stay distinct.
  return audio.voiceIsolation === true
}

function configureOnce() {
  if (configured || typeof window === 'undefined') {
    return
  }
  configured = true
  Alkove.configure({
    modelBaseUrl: '/alkove/',
    assetBaseUrl: '/alkove/',
  })
}

function notify(direct) {
  modeListeners.forEach((listener) => listener(direct))
}

export function onIsolationMode(listener) {
  modeListeners.add(listener)
  return () => modeListeners.delete(listener)
}

export function primeModels() {
  configureOnce()
  if (typeof window === 'undefined') {
    return Promise.resolve()
  }
  return Alkove.preload('agent').catch(() => {})
}

export function warmAudio() {
  if (typeof window === 'undefined' || !window.AudioContext) {
    return null
  }
  installIsolation()
  if (!context || context.state === 'closed') {
    context = new AudioContext()
  }
  context.resume().catch(() => {})
  return context
}

export function markAgentSpeaking(on) {
  speaking = Boolean(on)
  modeReleaseAt = speaking ? 0 : Date.now() + MODE_HOLD_MS
}

function playbackLevel(measured) {
  if (playbackAttached) {
    return measured
  }
  if (speaking || Date.now() < modeReleaseAt) {
    return LOUD
  }
  return measured
}

function readRms(analyser, buffer) {
  if (!analyser || !buffer || analyser.context?.state === 'closed') {
    return 0
  }
  try {
    analyser.getFloatTimeDomainData(buffer)
  } catch {
    return 0
  }
  let sum = 0
  for (let i = 0; i < buffer.length; i += 1) {
    sum += buffer[i] * buffer[i]
  }
  return Math.sqrt(sum / buffer.length)
}

function disconnect(node) {
  try {
    node?.disconnect()
  } catch {
    // The node may already be gone with its context.
  }
}

function detachPlayback() {
  disconnect(playbackAnalyser)
  playbackAnalyser = null
  playbackBuf = null
  playbackAttached = false
}

function rememberPlayback(node) {
  if (!originalConnect || !node?.context || node.context.state === 'closed') {
    return
  }
  detachPlayback()
  try {
    const analyser = node.context.createAnalyser()
    analyser.fftSize = 1024
    analyser.smoothingTimeConstant = 0
    originalConnect.call(node, analyser)
    playbackAnalyser = analyser
    playbackBuf = new Float32Array(analyser.fftSize)
    playbackAttached = true
  } catch {
    playbackAttached = false
  }
}

function installPlaybackTap() {
  if (originalConnect || typeof AudioNode === 'undefined') {
    return
  }
  originalConnect = AudioNode.prototype.connect
  AudioNode.prototype.connect = function connect(destination) {
    const result = originalConnect.apply(this, arguments)
    if (
      typeof MediaStreamAudioDestinationNode !== 'undefined' &&
      destination instanceof MediaStreamAudioDestinationNode &&
      this.context &&
      this.context !== context
    ) {
      rememberPlayback(this)
    }
    return result
  }
}

function applyGate(open) {
  if (!gateGain || !context || context.state === 'closed') {
    return
  }
  if (open === gateOpen) {
    return
  }
  gateOpen = open
  const now = context.currentTime
  gateGain.gain.cancelScheduledValues(now)
  gateGain.gain.setTargetAtTime(open ? 1 : 0, now, 0.008)
}

function tickUplink() {
  if (!gateGain) {
    return
  }
  if (context?.state === 'suspended') {
    context.resume().catch(() => {})
  }
  const stepped = stepUplink(uplinkState, {
    ingesting,
    playbackRms: playbackLevel(readRms(playbackAnalyser, playbackBuf)),
    micRms: readRms(micAnalyser, micBuf),
  })
  uplinkState = stepped.state
  if (stepped.far !== farOn) {
    farOn = stepped.far
    current?.farEndActive(stepped.far)
  }
  applyGate(stepped.open)
}

function startMeter() {
  if (meterTimer) {
    return
  }
  meterTimer = setInterval(tickUplink, FRAME_MS)
}

function stopMeter() {
  if (meterTimer) {
    clearInterval(meterTimer)
    meterTimer = null
  }
}

function wrapTrack(track) {
  const audioContext = warmAudio()
  if (!audioContext) {
    return track
  }
  disconnect(micSource)
  disconnect(micAnalyser)
  disconnect(gateGain)
  const source = audioContext.createMediaStreamSource(new MediaStream([track]))
  micSource = source
  micAnalyser = audioContext.createAnalyser()
  micAnalyser.fftSize = 1024
  micAnalyser.smoothingTimeConstant = 0
  micBuf = new Float32Array(micAnalyser.fftSize)
  gateGain = audioContext.createGain()
  gateGain.gain.value = 0
  gateOpen = false
  const destination = audioContext.createMediaStreamDestination()
  source.connect(micAnalyser)
  source.connect(gateGain)
  gateGain.connect(destination)
  uplinkState = createUplinkState()
  farOn = null
  startMeter()
  const output = destination.stream.getAudioTracks()[0]
  if (!output) {
    return track
  }
  output.addEventListener('ended', () => {
    if (track.readyState === 'live') {
      track.stop()
    }
  })
  return output
}

function applyIngest() {
  if (gatedTrack && gatedTrack.readyState === 'live') {
    gatedTrack.enabled = ingesting
  }
  tickUplink()
}

export function silenceUntilHeld(track) {
  gatedTrack = track
  track.enabled = ingesting
  return track
}

export function setIngesting(on) {
  ingesting = Boolean(on)
  applyIngest()
}

function clearGate() {
  stopMeter()
  disconnect(micSource)
  disconnect(micAnalyser)
  disconnect(gateGain)
  micSource = null
  micAnalyser = null
  micBuf = null
  gateGain = null
  gateOpen = null
  farOn = null
  uplinkState = createUplinkState()
  detachPlayback()
}

export function releaseIsolation() {
  const input = current
  current = null
  gatedTrack = null
  ingesting = false
  speaking = false
  modeReleaseAt = 0
  clearGate()
  notify(false)
  if (input && input.status !== 'disposed') {
    input.dispose()
  }
}

function attach(input) {
  const stopListening = input.on('mode', (event) => {
    const direct = event.mode === 'raw' && event.reason && event.reason !== 'loading'
    notify(direct)
  })
  input.farEndActive(speaking)
  input.track?.addEventListener('ended', () => {
    stopListening()
    if (gatedTrack === input.track) {
      gatedTrack = null
    }
    if (current === input) {
      current = null
      notify(false)
    }
    if (input.status !== 'disposed') {
      input.dispose()
    }
  })
}

async function isolatedStream() {
  if (pending) {
    return pending
  }
  const audioContext = warmAudio()
  const run = (async () => {
    if (current && current.status !== 'disposed') {
      current.dispose()
      current = null
    }
    let input = null
    try {
      input = await createAgentInput({
        audioContext: audioContext ?? undefined,
        near: true,
        farEnd: 'manual',
        withTrack: true,
        normalize: true,
      })
      current = input
      attach(input)
      const track = input.track
      if (!track || track.readyState !== 'live') {
        throw new Error('O isolador não abriu o microfone.')
      }
      return new MediaStream([silenceUntilHeld(wrapTrack(track))])
    } catch (error) {
      if (input && input.status !== 'disposed') {
        input.dispose()
      }
      if (current === input) {
        current = null
      }
      throw error
    }
  })()
  pending = run.finally(() => {
    pending = null
  })
  return pending
}

export function installIsolation() {
  if (installed || typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return
  }
  installed = true
  configureOnce()
  installPlaybackTap()
  originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = (constraints) => {
    if (!isElevenLabsCapture(constraints)) {
      return originalGetUserMedia(constraints)
    }
    return isolatedStream().catch(() => {
      notify(true)
      return originalGetUserMedia(constraints).then((stream) => {
        const track = stream.getAudioTracks()[0]
        if (!track) {
          return stream
        }
        return new MediaStream([silenceUntilHeld(wrapTrack(track))])
      })
    })
  }
}
