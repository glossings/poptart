// The parity harness: one device, one block at a time, from a pipe.
//
// Built and run by osc-engine's native-device-parity.test.mjs, which plays the same input through
// the browser's JavaScript processor and through this and compares the two. It exists because
// poptart's own devices are the one part of the port that is a SECOND implementation rather than
// the same source compiled twice (see own/pd-own.h), and the only honest way to hold two
// implementations together is to run both.
//
// Not shipped, not linked into the extension: this has a main().
//
//   harness <device> <sampleRate> <frames> <blockSize> [bpm] [-k 0|1] [-n frame:note:vel ...]
//            [-S control:slot:rate:channels:frameLength:file ...] [-H control:slot:file ...]
//            [-A control:file ...] [-R file] [-r frame:0|1 ...] [-C seed:drift:spread:tracking]
//            [-p frame:id:pitch ...] [-B file]
//
// stdin, little-endian: the parameter values in REAL UNITS (the position-to-value conversion is
// pd_denormalize's job and is tested separately), then the input as interleaved stereo floats.
// stdout: the output as interleaved floats - stereo, or as many channels as the device writes
// (the Crossover's six). Notes come in on the command line, as
// `-n frame:note:velocity[:slide]` for an instrument (slide 1 = a note marked to slide, as
// /noteOn's third number says), and land ON THEIR FRAME: the run is cut there and
// the note made between the two pieces, as PoptartDevice cuts its render at a note's offset into
// the block. A fifth number on a note is its id (PdAny::noteIdOnAt), and `-p frame:id:pitch`
// moves the held note with that id to a new pitch at a frame (PdAny::notePitchAt). `-B file` is
// the track's bend, one value a frame in semitones (raw 32-bit floats), handed over as
// PoptartDevice hands it: the value at the start of each piece, and for a device that reads it per
// sample the piece's values whole while they move (PdAny::bendBuffer). `-k 0` says that nothing is routed into the slot's key input (the default for a
// sidechained device is that something is).
//
// `-S` is a FILE for a device that plays one - a granulator's sample, a convolver's impulse
// response, a wavetable. `control` is its index in the device's own control list, `slot` the
// entry on that control's option list it is loaded into, `channels` how many channels `file`
// holds interleaved (raw 32-bit floats at `rate`), and `frameLength` the wavetable frame length
// the file declares, 0 for none. The device is handed it in the shape the host hands one over
// (PdSample: the mono sum and the channels), and the host owns that memory for as long as the
// device plays it, so these vectors outlive the run.
//
// `-H` is a DRAWN curve, raw 32-bit floats, handed over as the host's /shape command does.
//
// `-r` says the track stops (0) or plays (1) from `frame` on, told at the start of the block that
// frame begins, as PoptartDevice tells it every block (PdAny::running). It plays until told.
//
// `-A` is a control with a SIGNAL on it: `file` is one value per frame, in real units, raw 32-bit
// floats. It is handed over as PoptartDevice hands a patched control over - the block's values
// in the device's buffer for it (PdAny::paramBuffer) - so the browser's processor, handed the
// same values as a block-long array, should come out the same. `-1` instead renders the run a
// sample at a time with the control set from the file at every sample and no buffer: the
// reference a per-sample buffer has to match.
//
// A device that asks for work off the audio thread (pd-device.h's work calls) has the whole round
// done in place, before the block that asked: what the server does over a few blocks, this does
// at once, so the run is the one the device would play once its work had landed.
//
// `-R file` writes what the device reports (pd_report) at the end of the run, as raw floats.
//
// `-W blocks` makes every work round after the first hand-overs land that many blocks after it
// was asked for, as a busy server's would: the device plays with the room it has meanwhile.
// `-P frame:control:value` changes a control (real units) at a frame, and `-T frame:control:slot:file`
// hands a table over at a frame, as the host's /shape does whenever the message arrives - ahead
// of a control due later, which is what lets a device make room before it is needed.

#include <cstdio>
#include <cstdlib>
#include <algorithm>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#include "pd-device.h"

namespace {

/** A note edge (kind 0, on or off by its velocity) or a held note's new pitch (kind 3). */
struct Note { int frame; float note; float velocity; bool slide; float id; int kind; };
struct Loaded {
  int param; int slot; double rate; int channels; int frameLength;
  std::vector<float> frames; std::vector<float> mono;
};
struct Drawn { int param; int slot; std::vector<float> table; };
struct Moving { int param; std::vector<float> values; };
struct Change { int frame; int param; float value; };
struct Timed { int frame; int param; int slot; std::vector<float> table; bool given; };

/** Every float in a file, which is how the harness is handed a sample. */
std::vector<float> readFloats(const char* path) {
  std::vector<float> out;
  FILE* file = std::fopen(path, "rb");
  if (!file) return out;
  float one = 0;
  while (std::fread(&one, sizeof(float), 1, file) == 1) out.push_back(one);
  std::fclose(file);
  return out;
}

}  // namespace

int main(int argc, char** argv) {
#ifdef _WIN32
  // The parameters, the input and the output are raw floats; Windows opens stdin and stdout in
  // text mode, which would turn a 0x0a byte into two and stop reading at the first 0x1a.
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  if (argc < 5) {
    std::fprintf(stderr, "usage: harness <device> <sampleRate> <frames> <blockSize> [bpm] [-n frame:note:vel ...]\n");
    return 2;
  }
  const char* name = argv[1];
  const double sampleRate = std::atof(argv[2]);
  const int frames = std::atoi(argv[3]);
  const int blockSize = std::atoi(argv[4]);
  const double bpm = argc > 5 && argv[5][0] != '-' ? std::atof(argv[5]) : 120.0;

  std::vector<Note> notes;
  std::vector<std::pair<int, bool>> runs;  // -r: the track stops or plays from a frame on
  std::vector<Loaded> samples;
  std::vector<Drawn> shapes;
  std::vector<Moving> moving;
  const char* reportFile = nullptr;
  int keyPatched = -1;
  // -C: character()'s voice half, said every block as the UGen says it (cmdCharacter).
  unsigned int characterSeed = 0;
  double characterDrift = 0, characterSpread = 0, characterTracking = 0;
  double loopSec = -1;   // -L: how late a chain in the device's feedback loop returns, as the UGen says it
  bool oneByOne = false;
  int workDelay = 0;
  std::vector<Change> changes;
  std::vector<Timed> timed;
  std::vector<float> bendValues;
  for (int i = 5; i < argc; ++i) {
    if (std::strcmp(argv[i], "-p") == 0 && i + 1 < argc) {
      int frame = 0;
      float id = 0, pitch = 60;
      if (std::sscanf(argv[++i], "%d:%f:%f", &frame, &id, &pitch) == 3) notes.push_back({ frame, pitch, 0.f, false, id, 3 });
      continue;
    }
    if (std::strcmp(argv[i], "-B") == 0 && i + 1 < argc) {
      bendValues = readFloats(argv[++i]);
      continue;
    }
    if (std::strcmp(argv[i], "-W") == 0 && i + 1 < argc) {
      workDelay = std::atoi(argv[++i]);
      continue;
    }
    if (std::strcmp(argv[i], "-P") == 0 && i + 1 < argc) {
      Change one{ 0, 0, 0 };
      if (std::sscanf(argv[++i], "%d:%d:%f", &one.frame, &one.param, &one.value) == 3) changes.push_back(one);
      continue;
    }
    if (std::strcmp(argv[i], "-T") == 0 && i + 1 < argc) {
      int frame = 0, param = 0, slot = 0;
      char file[1024] = { 0 };
      if (std::sscanf(argv[++i], "%d:%d:%d:%1023s", &frame, &param, &slot, file) == 4) {
        timed.push_back(Timed{ frame, param, slot, readFloats(file), false });
      }
      continue;
    }
    if (std::strcmp(argv[i], "-S") == 0 && i + 1 < argc) {
      int param = 0, slot = 0, channels = 1, frameLength = 0;
      double rate = 48000;
      char file[1024] = { 0 };
      if (std::sscanf(argv[++i], "%d:%d:%lf:%d:%d:%1023s", &param, &slot, &rate, &channels, &frameLength, file) == 6) {
        Loaded one{ param, slot, rate, channels < 1 ? 1 : channels, frameLength, readFloats(file), {} };
        if (one.frames.empty()) {
          std::fprintf(stderr, "harness: %s has no samples in it\n", file);
          return 1;
        }
        const int count = (int)(one.frames.size() / (size_t)one.channels);
        one.mono.resize((size_t)count);
        pd_mono_sum(one.frames.data(), count, one.channels, one.mono.data());
        samples.push_back(std::move(one));
      }
      continue;
    }
    if (std::strcmp(argv[i], "-H") == 0 && i + 1 < argc) {
      int param = 0, slot = 0;
      char file[1024] = { 0 };
      if (std::sscanf(argv[++i], "%d:%d:%1023s", &param, &slot, file) == 3) {
        Drawn one{ param, slot, readFloats(file) };
        if (one.table.empty()) {
          std::fprintf(stderr, "harness: %s has no points in it\n", file);
          return 1;
        }
        shapes.push_back(std::move(one));
      }
      continue;
    }
    if (std::strcmp(argv[i], "-A") == 0 && i + 1 < argc) {
      int param = 0;
      char file[1024] = { 0 };
      if (std::sscanf(argv[++i], "%d:%1023s", &param, file) == 2) {
        Moving one{ param, readFloats(file) };
        if (one.values.empty()) {
          std::fprintf(stderr, "harness: %s has no values in it\n", file);
          return 1;
        }
        moving.push_back(std::move(one));
      }
      continue;
    }
    if (std::strcmp(argv[i], "-R") == 0 && i + 1 < argc) {
      reportFile = argv[++i];
      continue;
    }
    if (std::strcmp(argv[i], "-1") == 0) {
      oneByOne = true;
      continue;
    }
    if (std::strcmp(argv[i], "-L") == 0 && i + 1 < argc) {
      loopSec = std::atof(argv[++i]);
      continue;
    }
    if (std::strcmp(argv[i], "-r") == 0 && i + 1 < argc) {
      int frame = 0, on = 1;
      if (std::sscanf(argv[++i], "%d:%d", &frame, &on) == 2) runs.push_back({ frame, on != 0 });
      continue;
    }
    if (std::strcmp(argv[i], "-C") == 0 && i + 1 < argc) {
      std::sscanf(argv[++i], "%u:%lf:%lf:%lf", &characterSeed, &characterDrift, &characterSpread, &characterTracking);
      continue;
    }
    if (std::strcmp(argv[i], "-k") == 0 && i + 1 < argc) {
      keyPatched = std::atoi(argv[++i]);
      continue;
    }
    if (std::strcmp(argv[i], "-n") != 0 || i + 1 >= argc) continue;
    int frame = 0;
    float note = 60, velocity = 1;
    int slide = 0;
    float id = 0;
    std::sscanf(argv[++i], "%d:%f:%f:%d:%f", &frame, &note, &velocity, &slide, &id);
    notes.push_back({ frame, note, velocity, slide != 0, id, 0 });
  }
  // In time order, the order given among events on one frame.
  std::stable_sort(notes.begin(), notes.end(), [](const Note& a, const Note& b) { return a.frame < b.frame; });
  // One note edge to the device, as PoptartDevice's playNote hands one over: at `offset` into the
  // piece, or between pieces at -1.
  const auto play = [](PdAny* device, const Note& one, int offset) {
    if (one.id != 0.f && device->takesNoteIds()) {
      const int at = offset < 0 ? 0 : offset;
      if (one.kind == 3) device->notePitchAt(one.id, one.note, at);
      else if (one.velocity > 0) device->noteIdOnAt(one.note, one.velocity, one.slide, one.id, at);
      else device->noteIdOffAt(one.note, one.id, at);
      return;
    }
    if (one.kind == 3) return;
    if (offset < 0) {
      if (one.velocity > 0 && one.slide) device->noteSlide(one.note, one.velocity);
      else if (one.velocity > 0) device->noteOn(one.note, one.velocity);
      else device->noteOff(one.note);
      return;
    }
    if (one.velocity > 0 && one.slide) device->noteSlideAt(one.note, one.velocity, offset);
    else if (one.velocity > 0) device->noteOnAt(one.note, one.velocity, offset);
    else device->noteOffAt(one.note, offset);
  };
  std::vector<float> bendPiece;

  const PdDeviceInfo* info = pd_find_device(name);
  if (!info) {
    std::fprintf(stderr, "harness: no device called %s\n", name);
    return 1;
  }
  PdAny* device = info->make();
  device->init(sampleRate);
  // Every file and curve, handed over as the host does: what the device has no room for yet it
  // asks room for through a work round, and is handed again after one (PdAny::sample).
  std::vector<bool> sampleGiven(samples.size(), false), shapeGiven(shapes.size(), false);
  for (int round = 0; round < 64; ++round) {
    bool all = true;
    for (size_t k = 0; k < samples.size(); ++k) {
      if (sampleGiven[k]) continue;
      const Loaded& one = samples[k];
      const int count = (int)one.mono.size();
      PdSample file{ one.mono.data(), one.channels > 1 ? one.frames.data() : one.mono.data(), count,
                     one.channels, one.rate, one.frameLength };
      sampleGiven[k] = device->sample(one.param, one.slot, file);
      all = all && sampleGiven[k];
    }
    for (size_t k = 0; k < shapes.size(); ++k) {
      if (shapeGiven[k]) continue;
      const Drawn& one = shapes[k];
      shapeGiven[k] = device->shape(one.param, one.slot, one.table.data(), (int)one.table.size());
      all = all && shapeGiven[k];
    }
    if (all) break;
    if (device->workWanted()) {
      device->work();
      device->workDone();
      device->workRelease();
    }
  }

  std::vector<float> params(static_cast<size_t>(info->paramCount) + 1, 0.f);
  if (info->paramCount > 0
      && std::fread(params.data(), sizeof(float), static_cast<size_t>(info->paramCount), stdin)
          != static_cast<size_t>(info->paramCount)) {
    std::fprintf(stderr, "harness: %s wants %d parameters\n", name, info->paramCount);
    return 1;
  }
  // As many channels as the device asked for, interleaved: its own pair, and the key after it
  // for one that takes a sidechain.
  const int inChannels = device->inChannels();
  std::vector<float> input(static_cast<size_t>(frames) * inChannels, 0.f);
  std::fread(input.data(), sizeof(float), input.size(), stdin);

  const int outChannels = device->outChannels();
  std::vector<float> output(static_cast<size_t>(frames) * outChannels, 0.f);
  const int stride = device->maxBlock();
  float* devIn = device->in();
  float* devOut = device->out();
  float* devParams = device->params();
  const int count = device->paramCount() < info->paramCount ? device->paramCount() : info->paramCount;

  size_t nextNote = 0;
  // A work round in flight under -W: the block it lands in, or -1 for none.
  long workDue = -1;
  long blockIndex = 0;
  // A control on a signal is handed over a value per sample, as the host does (PdAny::paramBuffer).
  const int piece = oneByOne && !moving.empty() ? 1 : blockSize;
  const bool offsets = device->takesNoteOffsets();
  int blockEnd = 0;
  for (int at = 0; at < frames;) {
    if (at >= blockEnd) blockEnd = at + piece;
    int until = blockEnd < frames ? blockEnd : frames;
    if (until - at > stride) until = at + stride;
    if (offsets) {
      // Every note in the piece, with its place in it: the device cuts its own block.
      while (nextNote < notes.size() && notes[nextNote].frame < until) {
        const Note& one = notes[nextNote++];
        play(device, one, one.frame > at ? one.frame - at : 0);
      }
    } else {
      // The notes due on this frame, then a piece up to the next note or the end of the block.
      while (nextNote < notes.size() && notes[nextNote].frame <= at) {
        play(device, notes[nextNote++], -1);
      }
      if (nextNote < notes.size() && notes[nextNote].frame < until) until = notes[nextNote].frame;
    }
    const int n = until - at;
    for (const Change& one : changes) {
      if (one.frame <= at && one.param >= 0 && one.param < count) params[static_cast<size_t>(one.param)] = one.value;
    }
    for (Timed& one : timed) {
      if (!one.given && one.frame <= at && !one.table.empty()) one.given = device->shape(one.param, one.slot, one.table.data(), (int)one.table.size());
    }
    for (int i = 0; i < count; ++i) devParams[i] = params[static_cast<size_t>(i)];
    for (const Moving& one : moving) {
      if (one.param < 0 || one.param >= count) continue;
      const auto valueAt = [&](int frame) {
        return one.values[static_cast<size_t>(frame) < one.values.size() ? static_cast<size_t>(frame) : one.values.size() - 1];
      };
      devParams[one.param] = valueAt(at);
      float* buffer = oneByOne ? nullptr : device->paramBuffer(one.param);
      if (!buffer) continue;   // a device that reads its controls once a call
      for (int i = 0; i < n; ++i) buffer[i] = valueAt(at + i);
      device->paramMoving(one.param, true);
    }
    if (workDelay > 0) {
      // The round lands late, as a busy server's does; a new one is asked for only once it has.
      if (workDue >= 0 && blockIndex >= workDue) {
        device->workDone();
        device->workRelease();
        workDue = -1;
        for (Timed& one : timed) {
          if (!one.given && one.frame <= at && !one.table.empty()) one.given = device->shape(one.param, one.slot, one.table.data(), (int)one.table.size());
        }
      }
      if (workDue < 0 && device->workWanted()) {
        device->work();
        workDue = blockIndex + workDelay;
      }
    } else if (device->workWanted()) {
      device->work();
      device->workDone();
      device->workRelease();
    }
    if (at + n >= blockEnd || until >= frames) blockIndex += 1;
    device->transport(bpm, static_cast<double>(at) / sampleRate);
    device->keyPatched(keyPatched >= 0 ? keyPatched != 0 : inChannels >= 4);
    device->noteRoute(!notes.empty());
    bool running = true;
    for (const auto& one : runs) if (one.first <= at) running = one.second;
    device->running(running);
    device->character(characterSeed, characterDrift, characterSpread, characterTracking);
    device->loop(loopSec);
    if (!bendValues.empty()) {
      const auto bendAt = [&](int frame) {
        return bendValues[static_cast<size_t>(frame) < bendValues.size() ? static_cast<size_t>(frame) : bendValues.size() - 1];
      };
      bendPiece.resize(static_cast<size_t>(n > 0 ? n : 1));
      bool moves = false;
      for (int i = 0; i < n; ++i) {
        bendPiece[static_cast<size_t>(i)] = bendAt(at + i);
        if (bendPiece[static_cast<size_t>(i)] != bendPiece[0]) moves = true;
      }
      device->bend(bendAt(at));
      device->bendBuffer(moves ? bendPiece.data() : nullptr);
    }
    for (int ch = 0; ch < inChannels; ++ch) {
      for (int i = 0; i < n; ++i) {
        devIn[ch * stride + i] = input[static_cast<size_t>(at + i) * inChannels + ch];
      }
    }
    device->process(n);
    for (int ch = 0; ch < outChannels; ++ch) {
      for (int i = 0; i < n; ++i) output[static_cast<size_t>(at + i) * outChannels + ch] = devOut[ch * stride + i];
    }
    at += n;
  }
  std::fwrite(output.data(), sizeof(float), output.size(), stdout);
  if (reportFile) {
    std::vector<float> report(4096, 0.f);
    const int got = device->report(report.data(), (int)report.size());
    FILE* file = std::fopen(reportFile, "wb");
    if (file) {
      if (got > 0) std::fwrite(report.data(), sizeof(float), (size_t)got, file);
      std::fclose(file);
    }
  }
  delete device;
  return 0;
}
