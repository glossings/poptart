// The finish character() puts on the main output: saturation, bump and rolloff, wow and flutter,
// hiss, sample-rate reduction, bit depth - each a module under own/dsp, each skipped at its off
// value.
//
// Translated from web-engine/src/devices/character.mjs, which says what each stage is and why the
// engine, not a pattern, is what opens one.

#include "own/pd-own.h"
#include "own/dsp/saturation.h"
#include "own/dsp/toneshape.h"
#include "own/dsp/wobble.h"
#include "own/dsp/hiss.h"
#include "own/dsp/degrade.h"
#include "pd-own-ids.h"

namespace pd_Character {

namespace ids = pd_ids::Character;
using namespace pd_own;

struct Device : pd_own::Device<ids::kCount> {
  Saturation saturation;
  ToneShape toneShape;
  Wobble wobble;
  Hiss hiss;
  Degrade degrade;
  double left[kBlock] = { 0 };
  double right[kBlock] = { 0 };

  void pd_init(double sr) {
    sampleRate = sr;
    saturation.init(sr);
    toneShape.init(sr);
    wobble.init(sr);
    degrade.init(sr);
  }

  void pd_process(int frames) {
    saturation.setDrive(p[ids::drive]);
    toneShape.set(p[ids::tone], p[ids::bump]);
    wobble.set(p[ids::wow], p[ids::flutter]);
    hiss.set(p[ids::hiss]);
    degrade.set(p[ids::bits], p[ids::rate]);
    const float* inl = inL();
    const float* inr = inR();
    for (int i = 0; i < frames; ++i) {
      left[i] = inl[i];
      right[i] = inr[i];
    }
    saturation.process(0, left, frames);
    saturation.process(1, right, frames);
    toneShape.process(0, left, frames);
    toneShape.process(1, right, frames);
    wobble.process(left, right, frames);
    hiss.process(0, left, frames);
    hiss.process(1, right, frames);
    degrade.process(left, right, frames);
    float* ol = outL();
    float* orr = outR();
    for (int i = 0; i < frames; ++i) {
      ol[i] = static_cast<float>(left[i]);
      orr[i] = static_cast<float>(right[i]);
    }
  }
};

}  // namespace pd_Character

extern "C" PdAny* pd_make_Character() { return new PdAdapter<pd_Character::Device>(); }
