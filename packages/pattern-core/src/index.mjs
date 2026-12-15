export { trackColorOf, registerWords } from './signal.mjs';
export { Sig, Signal, n, note, mini, s, se, sr, sp, say, synth, sine, saw, isaw, tri, square, rand, perlin, lfo, env, dur, midicc, midikeys, osc, macro, fxknob, choose, cat, irand, resetRandomSeeds, midi, audio, input, group, copy, pcopy, setCopyResolver, clips, setClipsOwner, setClipsResolver, clipsOwnerNow, pianoroll, _roll, liveRoll, _shape, _preset, _pack, _slices, liveSlices, _auto, liveAuto, auto, _groove, liveGroove, grooveText, setGlobalGroove, globalGroove, restoreGlobalGroove } from './signal.mjs';
export { normalizeSlicePositions, parseSlicePositions, serializeSlicePositions, normalizeSliceSet, normalizeSliceEntry, normalizeSliceFit, sliceSetIsEmpty, slicePositionsFor, sliceEntryFor, sliceSetKeys, parseSliceSet, serializeSliceSet, SLICE_DECIMALS } from './slices.mjs';
// Controls as top-level builders (control patterns) - the method form of each still lives
// on Sig; these are what let a combinator aim at one channel, x.mul(speed("-1")) / x.mul(clip(2)).
export { i, begin, end, loop, loopwrap, loopdir, speed, flip, stretch, stretchmode, fit, fitmode, slice, splice, splicemode, attack, decay, sustain, release, att, dec, sus, rel, envscale, grain, vel, clip, slide, octave, nudge, swing, swinggrid, swingvel, SAMPLER_CONTROL_NAMES } from './signal.mjs';
// The binops as top-level builders - a layer piece's own verb: .set(note(30), add(note(12))).
export { add, sub, mul, div, mod, set } from './signal.mjs';
export { struct, hold, seg, segment, chord, euclid } from './signal.mjs';
export { channelAt, soundingEnd, timeShift, grooveAt, grooveVelScale, endEdgeStep, withSoundingSpan, MAX_FX_SLOTS, monitorSig, channelDefault } from './signal.mjs';
export { steadyValue } from './signal.mjs';
export { setPatternWarn, lfoShapes, lfoPoints, withNoteGate, withEventSpan, noteGateFromGrid, sampleEnvIR, NOTE_GATE_LOOKBACK_CYCLES } from './signal.mjs';
export { feedMidiCC, feedMidiNote, midiInUse, midiDeviceCalls } from './midi.mjs';
// The controls drawn in the code that a MIDI controller moves (see widget-midi.mjs).
export { onWidgetMidi, setWidgetLearn, bindWidget, traceWidget, programmerModeWanted, setWidgetColors, setWidgetNames, setTrackBindings, trackBindings, setTrackColors, setTrackFlags } from './widget-midi.mjs';
// Grid controllers switched into their programmer mode while controls are bound to them.
export { CONTROLLER_PROFILES, profileOf, lightingOf, createControllerModes, setControllerPlatform } from './controller-modes.mjs';
export { hexToRgb127, shades, dim, nearestVelocity, PALETTE } from './light-colors.mjs';
// Focus: a grid controller's free pads follow the row of cells the editor is on (see grid-focus.mjs).
export { FOCUS_KINDS, FOCUS_ROWS, FOCUS_LAYOUTS, freePadRows, focusCells, setFocus, setFocusTracks, setFocusTrackColors, focusNow, focusTracks, focusScroll, focusTrackPage, ACID_PAD_ROWS, acidPool, acidPads, focusSelected, selectFocusStep, focusStepScroll, setFocusKnobs, focusKnobs, focusPool, SEQ_PAD_STEP_ROWS, seqPads, setFocusSeqSpan, focusSeqSpan, focusSeqScale, overdubOn, setOverdub, shiftHeld, setShiftHeld, focusSeqHeight, setFocusSeqHeight, scrollFocusSteps, KEYS_ROW_STEP, KEYS_ROOT_OCTAVE, KEYS_OCTAVE_RANGE, keysPads, keysScaleOf, setKeysTrack, keysTrackFor, focusKeysOctave, shiftKeysOctave, keysTable, performanceOn, setPerformance, CAPTURE_QUANTS, captureQuantize, setCaptureQuantize, stepRecordTarget, setStepRecord, stepRecordEdge, PERFORMANCE_QUANTS, performanceQuant, setPerformanceQuant, performancePads, tapCell, PAGE_KINDS, pagePads, DRUM_KINDS, drumBlockShape, drumPads, performanceRecording, setPerformanceRecording } from './grid-focus.mjs';
export { focusView, selectedColor, padKeysFor, stepRecordNote } from './widget-lights.mjs';
// A pad's hit played on a track, for the hosts' logs of notes played by hand (see pads.mjs).
export { onPadPlayed, padsRollNotes } from './pads.mjs';
// Lights sent back to the controller a control is bound to (see widget-lights.mjs).
export { controllerMap } from './controller-map.mjs';
export { createWidgetLights, desiredLights, ON_COLOR, PLAYHEAD_COLOR, LEARNING_COLOR } from './widget-lights.mjs';
export { takeMidiLearns, midiLearnWaiting, MIDI_LEARN_SETTLE_MS } from './midi-learn.mjs';
export { feedOsc, oscInUse, latestOsc, normalizeOscAddress } from './osc.mjs';
export { setAudioInputLayout, audioInputLayout, audioInputChannelCount, resolveInputChannels } from './audio-inputs.mjs';
export { setMacro, macroValue, MACRO_COUNT } from './macros.mjs';
export { setFxKnob, fxKnobValue, FX_KNOB_COUNT } from './fxknobs.mjs';
export { Scheduler, Transport, DeckClock, setEventLogger } from './scheduler.mjs';
export { parseScaleName, degreeToMidi, midiToDegree, noteToMidi, registerTuning, registeredTunings, parseScala, scaleSize, tuningNames, modeNames, ARP_ORDERS, ARP_ORDER_INFO } from './notes.mjs';
export { setGlobalScale, globalScale, scaleAtOctave, scaleParts, DEFAULT_SCALE, DEFAULT_SCALE_OCTAVE, pitchSetOf, midiNoteName } from './notes.mjs';
export { recordingToMini, UNQUANTIZED_GRID, recordingToRoll, captureWindow, recordStartCycle, UNQUANTIZED_ROLL_GRID, keyStrike } from './record.mjs';
export { parseMidiFile, midiFileToLanes, midiLanesToPianoroll, pickGrid, detectKey, GRID_CANDIDATES, BEATS_PER_CYCLE } from './midifile.mjs';
export { parseMini, getStepsForCycle, stepLocs } from './mini.mjs';
export { splitLabeledBlocks, isBareCallBlock, isBusBlock, isBodylessGroup, isRowlessBlock } from './labels.mjs';
export { audioReadsOf, busSendersOf, busShadows, busShadowWarner, evalBusShadows } from './bus-shadow.mjs';
export { isGroupSig, applyGroupTransforms, routeGroups, treeOfBlocks, normalizeGroupTree, parentsOf, ancestorsOf, descendantsOf, markerResolver, trackNames, monitorPicker, MONITOR_SUFFIX, groupOrder, GROUP_ROOT } from './groups.mjs';
export { injectLocations, injectLocationsMapped, isPatternPosition, miniOffRanges } from './locations.mjs';
export { blockSource, noteBlockFailure, describeEvalError, warningWhere, withPosition, withDeepStacks, nearestName, plainText, locateStack, lineCol, bracketProblem, resetBlockSources } from './eval-errors.mjs';
export { looksLikeShapeData, parseShapePoints, serializeShapePoints, sampleShape, sampleShapeTable, shapeFollows, curveInterp, SHAPE_PRESETS, parseAutoPoints, serializeAutoPoints, sampleAutoPoints, parseBendPoints, serializeBendPoints, sampleBendPoints, bendIsFlat } from './shape.mjs';
export { extractGroove, fitGrooveGrid, grooveHitsOnGrid, grooveHitsInCycles, grooveHitsFromFile } from './groove-extract.mjs';
export { looksLikeGrooveData, grooveNameLike, parseGroove, serializeGroove, grooveIsFlat, grooveHasVel, grooveSlot, grooveTimeAt, grooveVelAt, grooveRef, resolveGroove, grooveByName, GROOVE_PRESETS, GROOVE_NAMES } from './groove.mjs';
export { parsePianoRoll, serializePianoRoll, normalizePianoRollSteps, normalizePianoRollMode, pianoRollEventAt, noteIndex, noteSlice, noteNudge, noteNudgeChannel, pianoRollNotePos, placePianoRollNote, looksLikeNoteString, sliceNotesFor, PIANOROLL_DEFAULT_STEPS, PIANOROLL_MODES, PIANOROLL_DEFAULT_NOTE, PIANOROLL_DEFAULT_INDEX, PIANOROLL_DEFAULT_SLICE, PIANOROLL_MAX_NUDGE, PIANOROLL_MIN_LEN, pianoRollSwingCells, commitPianoRollSwing, pianoRollNoteGrid } from './pianoroll.mjs';
export { registerDeviceParams, deviceParamSpec, parseUnitValue } from './units.mjs';
export { clearRolls, restoreRolls, setRollLayer, setDefOwner, adoptDefs, defScope, defScopeOf, withDefDeck, lookupRoll, rollIds, lookupShape, liveShapeDef, shapeIds, lookupPreset, presetIds, lookupPack, packIds, lookupSlices, sliceSetIds, lookupAuto, autoIds, lookupGroove, grooveIds } from './rolls.mjs';
export { parseArrangement, serializeArrangement, looksLikeArrangeString, normalizeArrangeOpts, arrangementEnd, arrangementLoops, isWholeSongLoop, arrangementSpans, arrangementLabels, clipsOfLabel, reconcileArrangement, inSpans, ArrangeClock, ClipClock, songSteps, withClipShift, clipShiftNow, stepsUnderShift, _arrange, ARRANGE_DEFAULT_SNAP, ARRANGE_DEFAULT_LEN, ARRANGE_SONG_LOOP, ARRANGE_HOLD } from './arrange.mjs';
export { sampleSourcesOf, fittedCycles } from './sample-source.mjs';
export { routePlan, planRefs, routeLatencies, routeSlots, isRouteControl, routeControlDefault, CROSSOVER_DEVICE, CROSSOVER_MIN_HZ, CROSSOVER_MAX_HZ } from './route.mjs';
// The editor's inline widgets: controls drawn in the code (slider(), steps(), ...) and displays
// drawn under it (.scope(), .punchcard(), ...) - see widgets.mjs and widget-calls.mjs.
export { _input, _display, _at, sourceCalls, slider, knob, toggle, button, xy, pads, steps, sliders, matrix, kit, shiftreg, acid, seq, switcher, switcherPlaying, widgetPages, drumHit, seqHit, SHIFTREG_BITS, scope, spectrum, waveform, imager, meter, punchcard, chroma, BACKGROUND_DISPLAYS, beginWidgets, takeWidgets, abandonWidgets, setWidgetValue, widgetValue, widgetOption, seqLiveOptions, setSeqHand, rowCellSpans, rowsInBlock, displayWindow, displayNow, PLOT_POINTS_PER_CYCLE } from './widgets.mjs';
export { kitRowEdit, kitRowOverrides, kitRowSettings, kitSoundsOf, kitSoundsEdit, sameKitSounds, KIT_SOUND_OPTIONS } from "./widget-calls.mjs";
export { findWidgetCalls, widgetCallEdits, callArgs, parseCells, cellLoop, setCellLoop, toggleCell, setCellValue, randomRow, coarserRow, finerRow, randomValues, mutateRow, mutateValues, rerollValue, MUTATE_OPTION, DEVIATION_OPTION, MUTATE_LEAD_SEC, formatNumber, matrixRows, maskCode, optionsMask, optionsIndex, positionalArgs, optionNumber, optionEdit, optionDrop, mutateWritten, mutateEdit, optionWrite, trailingScale, widgetSize, widgetBox, callParsedFolded, sizeKeys, WIDGET_BOXES, rowSource, foldable, foldRange, cellCount, restRow, middleRow, DEFAULT_CELL_COUNT, INPUT_SIZES, DISPLAY_SIZES, FOLDED_WIDGETS, INPUT_WIDGETS, DISPLAY_WIDGETS, AUDIO_DISPLAYS, RAW_TEXT_WIDGETS, findColorCalls, findColorCallAt, colorCallEdit, findRecordCalls, recordCallEdits, recordTakeName, recordTakeEdit, findSourceCalls, sourceCallEdits, CURVES, positionOnCurve, valueOnCurve, recordTakeRowEdit, switcherBranch, switcherBranches, switcherOnSpan, switcherOnEdit, switcherOptionsInsert, switcherSlots, isSeqWidgetCall, pageEdits, applyCallEdits } from './widget-calls.mjs';
export { createWidgetHost, WIDGET_WINDOW, WIDGET_TAP_IDLE_MS } from './widget-host.mjs';
// .record() on a live control: its movement, recorded and looped (see motion.mjs).
export { TRIGGER_GRID, triggerGrid, triggerStep, sampledEdges, shapePulses, shapeEdges, edgeSteps, notePress, pressSteps, withPressWindow, setPressClock, createTriggerCounter, miniSameEveryCycle, takePeriod, rowWithPress, rowEdges, rowCells, shapeAsRow, buttonGrid, noteButtonGrid } from './triggers.mjs';
export { recordMotion, createMotionRecorder, motionWindow, takePoints, punchPoints, fitTake, takeMotionTakes, releaseWidget, withLiveReads, createStepReads, withStepReads, stepHeard, motionSourceOf, captureMotion, clearCaptureHistory, setMotionClock, feedParamMove, moveMark, paramMovesTogether, kitMove, seqMove, feedEnvMoves, motionPlaying, CAPTURE_KEEP_CYCLES, CAPTURE_KEEP_SEC, MOTION_DEFAULT_CYCLES, MOTION_IDLE_CYCLES } from './motion.mjs';
export { kitNoteOf, KIT_FIELDS, KIT_SOUNDS, KIT_FIRST_NOTE, KIT_STEPS, KIT_TYPES, kitSound, kitSoundValues, kitSoundsList, parseKitSound, kitSoundName, throwKitSounds, throwKitRow, throwKitGroove, kitRowsText, newKitSeed, kitPartOf, KIT_PRESETS } from './kit.mjs';
export { ACID_KNOBS, ACID_DEFAULT_STEPS, acidLoop, setAcidLoop, acidKnob, throwAcidRow, newAcidSeed, parseAcidRow, acidNotes, mutateAcidRow, setAcidStep, acidToken, acidPoolFor } from './acid.mjs';
export { SEQ_DEFAULT_STEPS, SEQ_ROOT, pagesOf, rowPages, seqReach, seqTimeline, seqPlayStep, parseSeqRow, seqToken, seqRestRow, seqNotes, setSeqStep, seqHeightFor, seqLoopSteps, seqDrawn, seqBakePulses, randomSeqHeights, seqLoopHits, seqDensityRow, seqStepAt, seqTapPress, seqTapRelease, seqHeightOfNote, seqNoteOfHeight, seqPlaceNote } from './seq.mjs';
export { CHARACTER_KNOBS, CHARACTER_KEYS, CHARACTER_OFF, CHARACTER_PRESETS, CHARACTER_PRESET_NAMES, scaleKnob, resolveCharacter, characterOutputOn, characterVoiceOn, normalizeCharacter, setGlobalCharacter, globalCharacter, restoreGlobalCharacter, findCharacterCallAt, readCharacterCall, characterCallEdits, applyCharacterEdits } from './character.mjs';
export { keysCallSpans, midikeysTracks, rollCallsIn, insertRollAfter, newNotes, resolveCaptures, ROUTE_PITCH_OPS, chainAfter, rollSlot, pitchShiftAfter, shiftNotes } from './keys-capture.mjs';
export { seqToMini, miniToSeq, simpleMini, seqToMiniEdit, miniToSeqEdit, trackScaleAt } from './seq-mini.mjs';
export { probedCellSteps } from './probed-grid.mjs';
export { setDeviceTrack, openTrack, performanceTrackIs, bindingLive, setKnobRings, knobRings, performanceState, watchPerformance } from './performance-learn.mjs';
export { createKnobLights, ringMessages, KNOB_LIGHTS_TICK_MS } from './knob-lights.mjs';
export { toEditors as toWidgetEditors } from './widget-midi.mjs';
