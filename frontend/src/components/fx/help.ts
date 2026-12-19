/** Hover-card text for every effects control, written for someone new to audio. */
export interface Help {
  title: string;
  what: string;
  sounds: string;
  when: string;
  start?: string;
}

export const HELP: Record<string, Help> = {
  /* ------------------------------------------------ top bar */
  bypass: {
    title: "FX On / Bypass",
    what: "Switches all the effects off at once, except Noise Suppression.",
    sounds: "Bypassed = your plain, clean voice. On = your voice with the current preset.",
    when: "Bypass for normal talking on Discord, On for singing. Shortcut: Ctrl+Alt+F works even when the app is hidden.",
  },
  preset: {
    title: "Preset",
    what: "A saved combination of every setting below: one click changes the whole sound.",
    sounds: "From Dry (nothing added) to Dreamy (huge space and long echoes).",
    when: "Start from a preset that's close to what you want, then adjust. Your noise and gate settings stay as they are.",
    start: "Warm Studio or Karaoke",
  },
  savePreset: {
    title: "Save preset",
    what: "Stores everything you hear right now under a name of your choice.",
    sounds: "Nothing changes: it's just saved.",
    when: "When you've found a sound you like and want to come back to it.",
  },
  ab: {
    title: "A / B compare",
    what: "Keeps two complete versions of your settings. Click to flip between them.",
    sounds: "You hear version A or version B instantly, so small differences are easy to judge.",
    when: "Tweak one version, flip, and keep whichever sounds better. “Copy” makes the other slot equal to what you hear now.",
  },
  tips: {
    title: "Hover tips",
    what: "Turns these explanation cards on or off.",
    sounds: "",
    when: "Switch them off once you know the controls.",
  },
  view: {
    title: "Simple / Pro",
    what: "Two views of the same sound. Simple shows 6 knobs; Pro shows every setting of every effect.",
    sounds: "Switching view doesn't change the sound.",
    when: "Use Simple day to day. Open Pro to see exactly what a Simple knob did, or to fine-tune.",
  },

  /* ------------------------------------------------ routing */
  delay: {
    title: "Effects delay",
    what: "How long your voice takes to go from the mic, through the effects, to your headphones.",
    sounds: "Under ~20 ms the reverb and echo feel attached to your voice. Above ~35 ms they start to feel late, like a separate sound.",
    when: "If it's high: in Settings → Advanced audio settings set Driver to “Auto (ASIO)” and Buffer to 128 (~15 ms). If you hear clicks, 256 is safer (~27 ms). Sing App picks its own buffer, so Focusrite Control's buffer setting doesn't matter.",
    start: "Buffer 128",
  },
  modeDirect: {
    title: "Direct Monitor + effects",
    what: "Your dry voice comes from the Scarlett's Direct Monitor (zero delay). The app adds only the effects on top.",
    sounds: "No delay at all on your voice. The echo and reverb follow a few ms later, which you can't hear.",
    when: "Almost always. Keep the Direct Monitor button on the Scarlett turned ON.",
  },
  modeApp: {
    title: "Everything through app",
    what: "Your whole voice goes through the computer. Turn the Scarlett's Direct Monitor OFF for this.",
    sounds: "You hear EQ and compressor changes too, but with a small delay (about 25-60 ms).",
    when: "Only when you want to hear the EQ / Compressor on your own voice, or when your device has no direct monitor.",
  },
  monitorLevel: {
    title: "Headphone level",
    what: "How loud the app's sound (effects) is in your headphones. Doesn't change Discord or recordings.",
    sounds: "Higher = the effects sit louder next to the Direct Monitor voice.",
    when: "If the reverb feels too loud or too quiet only for you.",
    start: "100%",
  },

  /* ------------------------------------------------ simple knobs */
  cleanup: {
    title: "Noise Suppression",
    what: "An AI model that removes steady background noise: fans, hum, keyboard, room hiss. It cleans what Discord and your recordings get.",
    sounds: "Higher = quieter background, but your voice can get slightly 'watery' near 100%.",
    when: "Always on for Discord. Turn down if your singing sounds processed. It never delays your headphones.",
    start: "80%",
  },
  reverb: {
    title: "Reverb",
    what: "Adds the sound of a room around your voice: the reflections bouncing off the walls.",
    sounds: "Low = small room, close and dry. High = big hall, spacious and smooth.",
    when: "Almost always a little. Slow ballads like more; fast or rap parts like less.",
    start: "30-50%",
  },
  echo: {
    title: "Echo",
    what: "Repeats your voice a short time later, fading out each time.",
    sounds: "Low = one soft repeat. High = several clear repeats, like a stadium.",
    when: "Long notes and slow songs. Too much on fast lyrics gets messy.",
    start: "0-30%",
  },
  chorus: {
    title: "Chorus",
    what: "Adds a slightly detuned copy of your voice, as if two of you were singing.",
    sounds: "Thicker, wider, a little shimmery.",
    when: "Thin-sounding voices, choruses of songs, dreamy styles. Usually low or off.",
    start: "0-30%",
  },
  tone: {
    title: "Tone",
    what: "Moves several EQ bands at once: towards Warm (more body) or Bright (more air).",
    sounds: "Warm = rounder, darker, softer. Bright = clearer, crisper, more present.",
    when: "Muffled mic → a bit Bright. Harsh or sharp voice → a bit Warm.",
    start: "Middle",
  },
  fxLevel: {
    title: "FX Level",
    what: "The volume of all the effects together (Chorus + Echo + Reverb), compared to your voice.",
    sounds: "Lower = effects in the background. Higher = effects up front.",
    when: "Quick way to make the whole preset subtler or stronger.",
    start: "100%",
  },

  /* ------------------------------------------------ pro: noise + gate */
  "cleanup.on": { title: "Noise Suppression on/off", what: "Switches the AI noise remover.", sounds: "Off = the room noise comes through.", when: "Leave on unless your room is silent." },
  "cleanup.strength": {
    title: "Strength",
    what: "How much of the noise-free signal replaces the original.",
    sounds: "100% = fully cleaned. Lower blends some of the natural signal back in.",
    when: "Lower it if your voice sounds robotic or 'underwater'.",
    start: "80%",
  },
  "gate.on": {
    title: "Gate",
    what: "Mutes the mic when you're not singing or talking.",
    sounds: "Silence between phrases instead of room noise. Too strict cuts off soft word endings.",
    when: "Noisy rooms. Works together with Noise Suppression.",
  },
  "gate.threshold_db": {
    title: "Threshold",
    what: "How loud the sound must be for the gate to open.",
    sounds: "Higher (closer to 0) = stricter, more gets muted. Lower = only true silence is muted.",
    when: "Raise it until background noise disappears, but stop before quiet words get cut.",
    start: "-55 dB",
  },
  "gate.release_ms": {
    title: "Release",
    what: "How long the gate stays open after you stop.",
    sounds: "Short = snaps shut. Long = gentle fade, keeps breath and word endings.",
    when: "Lengthen it if the ends of your words get cut off.",
    start: "150 ms",
  },

  /* ------------------------------------------------ pro: EQ */
  "eq.on": { title: "EQ", what: "An equalizer: turns groups of frequencies (bass, middle, treble) up or down.", sounds: "Shapes the colour of your voice.", when: "To fix muddiness, harshness or dullness." },
  "eq.lowcut_hz": {
    title: "Low cut",
    what: "Removes everything below this frequency.",
    sounds: "Removes rumble, desk bumps and 'boomy' breath pops.",
    when: "Always useful. Raise it for a thinner, phone-like sound.",
    start: "80-100 Hz",
  },
  "eq.low_db": { title: "Low (body)", what: "Turns the low range of your voice up or down.", sounds: "+ = fuller, warmer. − = lighter, less boomy.", when: "Thin voice: add a little. Boomy or muddy: remove.", start: "0 dB" },
  "eq.low_hz": { title: "Low frequency", what: "Where the Low band starts.", sounds: "Higher = the Low knob affects more of the voice.", when: "Rarely needed.", start: "180 Hz" },
  "eq.mid_db": { title: "Mid (presence)", what: "Turns one middle band up or down.", sounds: "+ around 2-4 kHz = clearer words. − = softer, less nasal or harsh.", when: "Words hard to understand: boost a little. Nasal or harsh: cut.", start: "0 dB" },
  "eq.mid_hz": { title: "Mid frequency", what: "Which middle frequency the Mid knob changes.", sounds: "~500 Hz = boxiness, ~1 kHz = nasal, ~3 kHz = clarity.", when: "Sweep it with a boost to find a problem, then cut there.", start: "2.5 kHz" },
  "eq.mid_q": { title: "Mid width (Q)", what: "How wide the Mid band is.", sounds: "Low Q = broad and gentle. High Q = narrow, surgical.", when: "Narrow for fixing one bad frequency, wide for tone shaping.", start: "1.0" },
  "eq.high_db": { title: "High (air)", what: "Turns the treble up or down.", sounds: "+ = brighter, more 'air' and breath. − = darker, smoother.", when: "Dull mic: add. Sharp S sounds: remove.", start: "0 dB" },
  "eq.high_hz": { title: "High frequency", what: "Where the High band starts.", sounds: "Higher = only the very top (air) is changed.", when: "Rarely needed.", start: "8 kHz" },

  /* ------------------------------------------------ pro: compressor */
  "comp.on": {
    title: "Compressor",
    what: "Automatically turns loud parts down so your loud and soft parts are closer in volume.",
    sounds: "More even, more 'produced' and present. Too much = flat and squashed.",
    when: "Almost always for singing and Discord.",
  },
  "comp.threshold_db": { title: "Threshold", what: "The volume above which the compressor starts working.", sounds: "Lower = it works on more of your voice = more evening out.", when: "Lower it until loud notes stop jumping out.", start: "-20 dB" },
  "comp.ratio": { title: "Ratio", what: "How strongly loud parts are turned down.", sounds: "2-4 = natural. 8+ = very flat, radio-like.", when: "Raise for a more controlled, punchy voice.", start: "3:1" },
  "comp.attack_ms": { title: "Attack", what: "How fast the compressor reacts to a loud sound.", sounds: "Fast = smoother, catches every peak. Slow = keeps the punch of consonants.", when: "Rarely needed.", start: "8 ms" },
  "comp.release_ms": { title: "Release", what: "How fast it lets go after the loud part.", sounds: "Fast = livelier. Slow = smoother but can 'pump'.", when: "Rarely needed.", start: "120 ms" },
  "comp.makeup_db": { title: "Makeup gain", what: "Turns the whole voice back up after compression.", sounds: "Louder overall.", when: "If the voice got quieter after compressing.", start: "+4 dB" },

  /* ------------------------------------------------ pro: chorus */
  "chorus.on": { title: "Chorus", what: "A slightly detuned, moving copy of your voice.", sounds: "Thicker and wider.", when: "Dreamy or thin-sounding vocals." },
  "chorus.mix": { title: "Amount", what: "How loud the chorus copy is.", sounds: "More = more doubled and shimmery.", when: "Keep it subtle for natural singing.", start: "20%" },
  "chorus.rate_hz": { title: "Rate", what: "How fast the copy wobbles in pitch.", sounds: "Slow = gentle movement. Fast = vibrato-like warble.", when: "Slow is more natural.", start: "0.8 Hz" },
  "chorus.depth": { title: "Depth", what: "How far the copy moves away from your pitch.", sounds: "More = more detuned, more obvious.", when: "Low for subtle thickening.", start: "25%" },
  "chorus.delay_ms": { title: "Delay", what: "How far behind your voice the copy sits.", sounds: "Short = tight doubling. Long = more separated.", when: "Rarely needed.", start: "8 ms" },

  /* ------------------------------------------------ pro: echo */
  "echo.on": { title: "Echo", what: "Repeats your voice after a gap.", sounds: "Space and drama on long notes.", when: "Slow songs, long notes." },
  "echo.mix": { title: "Amount", what: "How loud the repeats are.", sounds: "More = more obvious echo.", when: "Keep it under your voice so words stay clear.", start: "15-30%" },
  "echo.time_ms": {
    title: "Time",
    what: "The gap between your voice and each repeat. Tap the beat with “Tap” to match the song.",
    sounds: "Short (60-120 ms) = 'slapback' thickness. Medium (200-300 ms) = classic. Long (400+ ms) = big and spacious.",
    when: "You don't need to touch this. If repeats sound messy on a song, tap its beat.",
    start: "250 ms",
  },
  "echo.feedback": { title: "Repeats", what: "How many times the echo repeats before fading out.", sounds: "Low = one or two repeats. High = a long trail.", when: "Lower for fast songs.", start: "30%" },
  tap: {
    title: "Tap tempo",
    what: "Click this button along with the song's beat (3-4 taps). The echo time locks to it.",
    sounds: "Repeats land on the beat: tidier echoes.",
    when: "Optional, for when echoes sound cluttered on a particular song.",
  },

  /* ------------------------------------------------ graphs */
  eqGraph: {
    title: "EQ graph",
    what: "The line shows how much each pitch range of your voice is boosted (above the middle) or cut (below). Purple shadow = your voice right now.",
    sounds: "Left = low and deep (body, rumble). Middle = voice clarity. Right = high (air, 'S' sounds).",
    when: "Drag a dot up to boost that area, down to cut it, sideways to move it. Scroll on the Mid dot to make it wider or narrower. Double-click a dot to reset it.",
  },
  dynGraph: {
    title: "Gate + Compressor graph",
    what: "How loud you go in (left→right) versus how loud you come out (bottom→top). The white dot is your voice right now.",
    sounds: "Steep drop on the left = the gate muting quiet noise. Flatter part on the right = the compressor taming loud notes.",
    when: "Drag the teal dot to set where the gate mutes. Drag the orange dot to set where compression starts, and the orange square up/down for how strong.",
  },
  echoGraph: {
    title: "Echo graph",
    what: "Each orange bar is one repeat of your voice, after the gap shown on the time line.",
    sounds: "Taller bars = louder repeats. More bars = longer echo trail.",
    when: "Drag the first repeat's dot to change time and loudness; drag the second one to make the trail longer or shorter.",
  },
  reverbGraph: {
    title: "Reverb graph",
    what: "The shape of the room sound after you stop singing: how loud it is and how long it takes to fade.",
    sounds: "Short, low tail = small room. Long, tall tail = big hall.",
    when: "Drag the dot right for a bigger room, up for more reverb.",
  },

  /* ------------------------------------------------ pro: reverb */
  "reverb.on": { title: "Reverb", what: "The sound of a room around your voice.", sounds: "From a small room to a cathedral.", when: "Almost always a little." },
  "reverb.mix": { title: "Amount", what: "How loud the room sound is.", sounds: "More = further away, more washed.", when: "Less for clarity, more for ballads.", start: "20-35%" },
  "reverb.size": { title: "Size", what: "How big the room is, so how long the reverb lasts.", sounds: "Small = short and tight. Large = long, smooth tail.", when: "Bigger for slow songs.", start: "50%" },
  "reverb.damping": { title: "Damping", what: "How quickly the high frequencies of the reverb fade.", sounds: "High = darker, softer room. Low = brighter, more sparkly.", when: "Raise it if the reverb sounds harsh or hissy.", start: "50%" },
  "reverb.width": { title: "Width", what: "How wide the reverb spreads between left and right.", sounds: "100% = wide stereo. 0% = narrow, centred.", when: "Rarely needed. Discord plays mostly in mono anyway.", start: "100%" },

  /* ------------------------------------------------ pro: limiter */
  "limiter.on": { title: "Limiter", what: "A safety ceiling: nothing can get louder than it.", sounds: "Stops sudden loud peaks from distorting.", when: "Leave on." },
  "limiter.threshold_db": { title: "Ceiling", what: "The maximum level allowed out. Anything quieter passes unchanged.", sounds: "Lower = loud moments get flattened sooner. It never makes you louder.", when: "Leave near -1 dB.", start: "-1 dB" },
  "limiter.release_ms": { title: "Release", what: "How quickly the limiter lets go.", sounds: "Rarely audible.", when: "Rarely needed.", start: "100 ms" },

  /* ------------------------------------------------ Discord */
  discordSend: {
    title: "Send to Discord",
    what: "Sends your voice + effects into the virtual cable. Discord hears it if its microphone is “CABLE Output”.",
    sounds: "Your friends hear exactly what you hear (plus your dry voice).",
    when: "Leave on. While Sing App is closed, Discord would hear silence: switch Discord's mic back to the Scarlett then.",
  },
  discordSetup: {
    title: "Discord setup (once)",
    what: "1) Windows Sound settings (mmsys.cpl) → Playback → “CABLE Input” → Properties → Levels: 100 (below 100 makes you quieter in Discord). 2) In Discord: User Settings → Voice & Video. Input Device: “CABLE Output (VB-Audio Virtual Cable)”. Then turn OFF: Noise Suppression (set to None), Echo Cancellation, and Automatic Gain Control.",
    sounds: "Discord's own processing would cut your reverb tails and squash singing. Sing App's Noise Suppression replaces it.",
    when: "Once. If Discord cuts your words, set Input Sensitivity manually (low) or use Push to Talk.",
  },
  volume: {
    title: "Output volume",
    what: "How loud your voice is in Discord and in your effects recordings, from 0% to 1000%. Your headphones are not affected.",
    sounds: "Higher = louder for your friends. Above 100% a limiter catches the loudest moments, so it never crackles.",
    when: "If friends say you're too quiet. The Mic test (Settings) suggests a value. A very high value also makes room noise louder: turning the Scarlett's GAIN knob up is the cleaner fix.",
    start: "Run the Mic test and press Apply",
  },
  micTest: {
    title: "Mic test",
    what: "Records 5 seconds of your voice where Discord listens (the cable, Windows volume included), shows how loud it is, and suggests an Output volume. It also tells you if Windows turned the cable down.",
    sounds: "Afterwards you can play the take back in your headphones: as Discord hears it, or your plain mic.",
    when: "Once after setting up, and whenever friends say you're too quiet or too loud. Keep Discord's own Input Volume at 100%: the test can't see Discord's sliders.",
    start: "Sing a loud line, then press Apply on the suggestion",
  },
  discordSong: {
    title: "Send song too",
    what: "Also sends the karaoke song to Discord, so friends hear you with the music.",
    sounds: "Discord compresses audio heavily, so music sounds a bit rough.",
    when: "Karaoke with friends. Off for normal talking.",
  },
  rescanDevices: {
    title: "Find devices again",
    what: "Asks Windows for a fresh list of microphones and headphones, then restarts the audio.",
    sounds: "A short gap in your headphones (about a second) while the audio restarts.",
    when: "Your Scarlett (or another device) is missing from the lists, for example after it was unplugged, switched off or asleep when Sing App started.",
    start: "Click it once, then pick the Focusrite under Microphone.",
  },
  discordDevice: { title: "Cable device", what: "Which virtual cable the Discord send goes into.", sounds: "", when: "Leave on Auto unless you use a different virtual cable." },

  /* ------------------------------------------------ recording + meters */
  recordFx: { title: "Record with effects", what: "Each take also saves a file of your voice with the effects (…_fx.wav).", sounds: "", when: "Leave on. The dry file (no effects) is always saved too." },
  recordMix: { title: "Record full mix", what: "Each take also saves your voice + effects mixed with the song (…_mix.wav).", sounds: "", when: "When you want a finished karaoke recording to share." },
  meterIn: {
    title: "Input level",
    what: "How loud your mic arrives from the Scarlett, before any effect. The number is the recent peak in dB (0 = the loudest the Scarlett can take).",
    sounds: "",
    when: "Loud singing should reach the yellow zone, never red. Red = turn the GAIN knob on the Scarlett down (its ring turns red too).",
  },
  meterOut: { title: "Output level", what: "How loud your processed voice is (what Discord and recordings get). The number is the peak in dB.", sounds: "", when: "Should peak around the yellow zone. The limiter stops it at the top." },

  /* ------------------------------------------------ panels and timeline */
  panelPopOut: {
    title: "Pop out / dock back",
    what: "Moves this panel into its own floating window over the others, or puts a floating one back into the layout.",
    sounds: "",
    when: "To keep one panel big while you sing. Shortcut: drag a tab out of its bar and let go where nothing lights up: it floats right there.",
  },
  panelMaximize: {
    title: "Maximize",
    what: "Shows this panel over the whole layout; click again to bring the others back.",
    sounds: "",
    when: "For a quick close look at one panel, then back.",
  },
  songTimeline: {
    title: "Song timeline",
    what: "The whole song, drawn as the singer's waveform: tall bars are where they sing loudly, gaps are instrumental parts. The bright part is what has played.",
    sounds: "",
    when: "Click or drag anywhere on it to move the song; every panel follows while you drag. −5s / +5s (or the ← → keys) step back and forward; Shift+← → steps 1 s. You can also drag sideways inside the singer's Pitch, Waveform and Spectrogram panels.",
    start: "← to replay the last line",
  },
  timeSpan: {
    title: "Time span",
    what: "How many seconds the pitch, waveform and spectrogram panels show. They always show the same span, so one moment lines up across them.",
    sounds: "",
    when: "Short (4–6 s) to see detail in a note, long (15–30 s) to see a whole phrase. Dragging the time ruler at the bottom of a panel does the same.",
    start: "8 s",
  },
};
