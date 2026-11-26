// The finish's tone: a second-order Butterworth rolloff (tone, Hz; 20000 or more is off) and a
// lift at 50 Hz with half as much dip around 22 Hz (bump, dB; 0 is off).
//
// Translated line for line from web-engine/src/dsp/toneshape.mjs.
#pragma once

#include <cmath>

#include "own/pd-own.h"
#include "own/dsp/biquad.h"

namespace pd_own {

constexpr double kToneOffHz = 20000;
constexpr double kBumpHz = 50;
constexpr double kBumpQ = 1;
constexpr double kDipHz = 22;
constexpr double kDipQ = 1.4;
constexpr double kDipShare = 0.5;

struct ToneShape {
  double sampleRate = 48000;
  Biquad lp[2];
  Biquad bump[2];
  Biquad dip[2];
  double tone = kToneOffHz;
  double bumpDb = 0;

  void init(double sr) { sampleRate = sr; }

  void set(double toneHz, double bumpDbIn) {
    if (toneHz != tone) {
      if (tone >= kToneOffHz) for (auto& f : lp) f.reset();
      tone = toneHz;
      if (toneHz < kToneOffHz) for (auto& f : lp) f.set(kLowPass, toneHz, 0, M_SQRT1_2, sampleRate);
    }
    if (bumpDbIn != bumpDb) {
      if (bumpDb == 0) {
        for (auto& f : bump) f.reset();
        for (auto& f : dip) f.reset();
      }
      bumpDb = bumpDbIn;
      if (bumpDbIn != 0) {
        for (auto& f : bump) f.set(kPeak, kBumpHz, bumpDbIn, kBumpQ, sampleRate);
        for (auto& f : dip) f.set(kPeak, kDipHz, -bumpDbIn * kDipShare, kDipQ, sampleRate);
      }
    }
  }

  bool active() const { return tone < kToneOffHz || bumpDb != 0; }

  void process(int ch, double* buf, int count) {
    if (bumpDb != 0) {
      for (int i = 0; i < count; ++i) buf[i] = dip[ch].next(bump[ch].next(buf[i]));
    }
    if (tone < kToneOffHz) {
      for (int i = 0; i < count; ++i) buf[i] = lp[ch].next(buf[i]);
    }
  }
};

}  // namespace pd_own
