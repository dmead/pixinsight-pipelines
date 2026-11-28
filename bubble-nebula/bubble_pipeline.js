#engine v8
// ============================================================================================================
// Bubble Nebula (NGC 7635) SHO pipeline for PixInsight: one PJSR file, from calibrated subs to a release.
//
// Stages (run in this order; each can be run on its own, and each skips work whose outputs already exist):
//   calibrate  new nights: bias + flat, no darks, cosmetic high sigma 10, f32, auto pedestal  -> <nightsDir>/<night>
//   blink      metrics of the new subs against the last stack + a contact sheet (read-only)  -> <nightsDir>/blink-<night>
//   file       kept subs -> all-calibrated-lights, verdicts in CONFIG.file.rejects -> all-rejected-lights
//   stack      overscan trim -> SubframeSelector cull -> StarAlignment -> LN references -> LocalNormalization
//              -> ImageIntegration -> DrizzleIntegration 2x                                -> <work>/stack/masters
//   crop       common well-covered area from the drizzle weight maps                       -> <work>/proc/crop.json
//   process    crop, ABE, BlurXTerminator, NoiseXTerminator, linked stretch, StarXTerminator; linear RGB,
//              plate solve (ImageSolver library), SPCC broadband, RGB star layer          -> <work>/proc/{linear,stretched}
//   colour     superluminance (Ha + O3 / S2 1.5-25 px detail), SHO colour map, hue / chroma finish, LRGB,
//              SPCC stars screened on                                                      -> <work>/proc/colour
//   finish     plate solution attached, 2048 px PNG / JPG, 100 % crops (review copies)     -> <work>/proc/final
//   release    release XISFs, annotated renders (AnnotateImage library), social + crop PNGs -> <releaseDir>/<name>
//
// Note for editing: PixInsight's preprocessor reads a slash-star inside a // comment as the start of a block comment.
//
// No local pixel edits: every pixel-changing step is a PixInsight process, a blur, or one PixelMath expression
// applied the same way to every pixel. The only network-free external inputs are the local Gaia DR3 / DR3-SP
// databases, the master bias and the master flats named in CONFIG.
//
// Run headless (slot 3 or 4: their settings already have a swap folder and the ImageSolver settings):
//   PixInsight.exe -n=3 --automation-mode --no-startup-scripts --force-exit -r="<this file>"
// The stages to run are CONFIG.run, unless the script gets arguments (-r="<this file>,stack,crop,...").
// Needs PixInsight 1.9.x with RC-Astro BlurXTerminator, NoiseXTerminator and StarXTerminator.
// ============================================================================================================

// PixInsight's ImageSolver and AnnotateImage scripts, loaded as libraries (both define VERSION / TITLE). In library
// mode ImageSolver expects the including script to name the settings module.
#define SETTINGS_MODULE "ImageSolver"
#define USE_SOLVER_LIBRARY true
#include "C:/Program Files/PixInsight/src/scripts/ImageSolver/ImageSolver.js"
#undef VERSION
#undef TITLE
#define USE_ANNOTATE_LIBRARY true
#include "C:/Program Files/PixInsight/src/scripts/AnnotateImage/AnnotateImage.js"
#undef VERSION
#undef TITLE

var CONFIG = {
   name: "BubbleNebula_combined_2026-11-23",                   // file names in <work>/proc/colour and /final
   run: ["stack", "crop", "process", "colour", "finish", "release"],
   // folders: placeholders, set in bubble_pipeline.local.json (see the loader below the CONFIG block)
   paths: {
      raw: "<raw subs folder>",                                  // raw subs: <raw>/<night>/LIGHT, .fits
      nightsDir: "<calibrated nights folder>",                   // calibrate output, one folder per night
      calibrated: "<kept calibrated subs folder>",               // every kept calibrated sub (stack input)
      rejected: "<rejected subs folder>",
      bias: "<master bias .xisf>",
      flats: "<master flats folder>",                            // masterFlat_BIN-1_3008x3028_FILTER-<filter>_mono.xisf
      work: "<work folder>",                                     // <work>/stack and <work>/proc
      releaseDir: "<release folder>",
      gaiaDR3: ["<Gaia DR3 .xpsd files>"],
      gaiaDR3SP: "<Gaia DR3/SP .xpsd files, %02d = 01 .. 20>",
      gaiaDR3SPCount: 20
   },
   calibrate: { nights: ["2026-11-19", "2026-11-20"] },
   blink: { nights: ["2026-11-19", "2026-11-20"],
            ref: "<measurements.csv of the last stack>",         // metrics of the last stack
            maxEcc: 0.83, softFwhm: 1.5, fewStars: 0.5, noisy: 1.5 },
   file: {
      nights: ["2026-11-19", "2026-11-20"],
      // [stem or stem prefix, reason]: verdicts from the blink sheet
      rejects: [
         ["2026-11-19_19-22-30_oxygen3", "trailed (stars are short streaks)"],
         ["2026-11-19_19-53-24_oxygen3", "cloud: 1235 stars vs 2600, e 0.82"],
         ["2026-11-19_20-08-45_oxygen3", "trailed / cloud: 97 stars, e 0.98"],
         ["2026-11-19_21-00-20_halpha", "cloud: 908 stars vs 2500, noise 1.8x"],
         ["2026-11-19_21-55-45_halpha", "cloud: 1172 stars, noise 1.6x"],
         ["2026-11-19_22-19-32_sulfur", "cloud: 2037 stars vs 2900, noise 1.8x"],
         ["2026-11-19_22-30-00_sulfur", "clouded out: 391 stars, noise 3.0x"],
         ["2026-11-19_22-40-18_sulfur", "clouded out: 461 stars, noise 2.8x"],
         ["2026-11-19_22-50-53_sulfur", "clouded out: 477 stars, noise 2.8x"],
         ["2026-11-19_23-01-14_sulfur", "clouded out: 193 stars, noise 3.4x"],
         ["2026-11-20_", "uncooled (+8 to +9 C) and soft: FWHM 1.4-1.6x, ~900 stars vs 2500"]
      ]
   },
   stack: {
      // group = filter + exposure class (_s <= 60 s, _l longer): drizzle drop shrink
      groups: { halpha_l: 0.8, oxygen3_l: 0.9, sulfur_l: 0.9, red_s: 1.0, green_s: 1.0, blue_s: 1.0 },
      refGroup: "halpha_l", refNight: "2026-11-03_22-10-43",   // registration reference: best Ha of this session
      distortion: true, maxEcc: 0.83, scale: { "default": 1.762 }, // arcsec / px of the trimmed subs
      trimTop: 11, trimBottom: 6,                               // QHY533M overscan rows (3028 -> 3011)
      // the v1 visual blink verdicts + the 2026-11-16 off-target O3
      exclude: [
         "2026-08-20_05-38-47_blue_1.70_60.00s_0000_c", "2026-08-20_05-40-53_blue_1.80_60.00s_0001_c", "2026-08-20_05-42-59_blue_1.90_60.00s_0002_c",
         "2026-08-20_05-45-03_blue_2.00_60.00s_0003_c", "2026-08-20_05-46-05_blue_2.00_60.00s_0004_c", "2026-08-20_05-47-06_blue_2.00_60.00s_0005_c",
         "2026-08-20_05-48-07_blue_2.00_60.00s_0006_c", "2026-08-20_05-49-08_blue_2.10_60.00s_0007_c", "2026-08-20_05-50-10_blue_2.10_60.00s_0008_c",
         "2026-08-20_05-51-11_blue_2.10_60.00s_0009_c", "2026-08-20_05-52-12_blue_2.10_60.00s_0010_c", "2026-08-20_05-53-13_blue_2.10_60.00s_0011_c",
         "2026-08-20_05-54-15_blue_2.10_60.00s_0012_c", "2026-08-20_05-55-16_blue_2.10_60.00s_0013_c", "2026-08-20_05-56-17_blue_2.10_60.00s_0014_c",
         "2026-08-20_05-57-19_blue_2.10_60.00s_0015_c", "2026-08-20_05-58-20_blue_2.10_60.00s_0016_c", "2026-08-20_05-59-21_blue_2.10_60.00s_0017_c",
         "2026-08-20_06-00-23_blue_2.10_60.00s_0018_c", "2026-08-20_06-01-24_blue_2.10_60.00s_0019_c", "2026-08-25_06-12-01_blue_-0.00_60.00s_0000_c",
         "2026-08-25_06-14-13_blue_-0.00_60.00s_0001_c", "2026-08-25_06-16-25_blue_-0.00_60.00s_0002_c", "2026-08-25_06-18-37_blue_-0.00_60.00s_0003_c",
         "2026-08-25_06-20-49_blue_0.00_60.00s_0004_c", "2026-08-25_06-23-01_blue_0.00_60.00s_0005_c", "2026-08-25_06-25-13_blue_-0.00_60.00s_0006_c",
         "2026-08-25_06-27-23_blue_-0.00_60.00s_0007_c", "2026-08-25_06-29-35_blue_-0.00_60.00s_0008_c", "2026-08-25_06-31-47_blue_0.00_60.00s_0009_c",
         "2026-08-25_06-33-57_blue_-0.00_60.00s_0010_c", "2026-08-25_06-36-09_blue_0.00_60.00s_0011_c", "2026-08-25_06-38-21_blue_0.00_60.00s_0012_c",
         "2026-08-25_06-40-33_blue_0.00_60.00s_0013_c", "2026-08-25_06-42-45_blue_-0.00_60.00s_0014_c", "2026-08-25_06-44-57_blue_0.00_60.00s_0015_c",
         "2026-08-25_06-47-09_blue_-0.00_60.00s_0016_c", "2026-08-25_06-49-21_blue_0.00_60.00s_0017_c", "2026-08-25_06-51-33_blue_0.00_60.00s_0018_c",
         "2026-08-25_06-53-45_blue_0.00_60.00s_0019_c", "2026-08-20_04-50-57_green_3.40_60.00s_0000_c", "2026-08-20_04-51-58_green_3.10_60.00s_0001_c",
         "2026-08-20_04-54-07_green_1.60_60.00s_0002_c", "2026-08-20_04-55-08_green_1.40_60.00s_0003_c", "2026-08-20_05-00-09_green_1.70_60.00s_0004_c",
         "2026-08-20_05-01-10_green_1.70_60.00s_0005_c", "2026-08-20_05-03-14_green_1.90_60.00s_0006_c", "2026-08-20_05-07-53_green_3.60_60.00s_0007_c",
         "2026-08-20_05-08-54_green_3.90_60.00s_0008_c", "2026-08-20_05-10-57_green_3.70_60.00s_0009_c", "2026-08-20_05-15-35_green_4.30_60.00s_0010_c",
         "2026-08-20_05-17-41_green_3.60_60.00s_0011_c", "2026-08-20_05-18-43_green_3.10_60.00s_0012_c", "2026-08-20_05-20-49_green_3.30_60.00s_0013_c",
         "2026-08-20_05-21-50_green_4.20_60.00s_0014_c", "2026-08-20_05-26-29_green_3.90_60.00s_0015_c", "2026-08-20_05-28-35_green_2.10_60.00s_0016_c",
         "2026-08-20_05-29-36_green_1.60_60.00s_0017_c", "2026-08-20_05-30-37_green_1.40_60.00s_0018_c", "2026-08-20_05-34-09_green_1.40_60.00s_0019_c",
         "2026-08-25_05-50-33_green_-0.00_60.00s_0000_c", "2026-08-25_05-51-34_green_-0.00_60.00s_0001_c", "2026-08-25_05-52-35_green_-0.00_60.00s_0002_c",
         "2026-08-25_05-53-36_green_-0.00_60.00s_0003_c", "2026-08-25_05-54-37_green_0.00_60.00s_0004_c", "2026-08-25_05-55-37_green_-0.00_60.00s_0005_c",
         "2026-08-25_05-56-38_green_0.00_60.00s_0006_c", "2026-08-25_05-57-39_green_0.00_60.00s_0007_c", "2026-08-25_05-58-40_green_0.00_60.00s_0008_c",
         "2026-08-25_05-59-40_green_-0.00_60.00s_0009_c", "2026-08-25_06-00-41_green_-0.00_60.00s_0010_c", "2026-08-25_06-01-42_green_0.00_60.00s_0011_c",
         "2026-08-25_06-02-43_green_-0.00_60.00s_0012_c", "2026-08-25_06-03-43_green_0.00_60.00s_0013_c", "2026-08-25_06-04-44_green_-0.00_60.00s_0014_c",
         "2026-08-25_06-05-45_green_-0.00_60.00s_0015_c", "2026-08-25_06-06-46_green_-0.00_60.00s_0016_c", "2026-08-25_06-07-46_green_0.00_60.00s_0017_c",
         "2026-08-25_06-08-47_green_0.00_60.00s_0018_c", "2026-08-25_06-09-48_green_-0.00_60.00s_0019_c", "2025-10-20_23-35-00_halpha_-18.40_600.00s_0002_c",
         "2025-10-21_00-40-11_halpha_-19.00_600.00s_0003_c", "2025-10-21_01-00-37_halpha_-19.20_600.00s_0005_c", "2025-10-23_22-25-05_halpha_-19.20_600.00s_0000_c",
         "2025-10-23_22-35-38_halpha_-19.20_600.00s_0001_c", "2025-10-23_22-46-07_halpha_-19.40_600.00s_0002_c", "2025-10-23_22-56-29_halpha_-19.60_600.00s_0003_c",
         "2025-10-23_23-17-17_halpha_-19.90_600.00s_0005_c", "2025-10-24_20-41-32_halpha_-20.00_600.00s_0003_c", "2025-10-24_21-16-32_halpha_-19.90_600.00s_0006_c",
         "2025-10-24_21-26-51_halpha_-19.90_600.00s_0007_c", "2025-10-24_21-36-54_halpha_-19.90_600.00s_0000_c", "2026-08-10_05-12-26_halpha_3.90_600.00s_0000_c",
         "2026-08-10_05-22-41_halpha_3.80_600.00s_0001_c", "2026-08-20_03-04-59_halpha_1.90_600.00s_0001_c", "2026-08-20_03-15-22_halpha_4.50_600.00s_0002_c",
         "2026-08-20_03-25-24_halpha_3.60_600.00s_0003_c", "2026-08-20_03-43-04_halpha_3.70_600.00s_0004_c", "2026-08-20_03-56-50_halpha_3.80_600.00s_0005_c",
         "2026-08-30_01-09-35_halpha_-1.90_600.00s_0000_c", "2026-08-30_01-40-45_halpha_-2.00_600.00s_0003_c", "2026-11-07_18-32-17_halpha_-5.00_600.00s_0000_c",
         "2026-11-07_18-43-20_halpha_-4.90_600.00s_0001_c", "2026-11-07_18-53-21_halpha_-4.90_600.00s_0002_c", "2026-11-07_19-03-23_halpha_-4.90_600.00s_0003_c",
         "2026-11-07_19-19-39_halpha_-4.90_600.00s_0004_c", "2026-11-07_19-38-37_halpha_-4.90_600.00s_0005_c", "2025-10-18_21-50-51_oxygen3_-13.70_600.00s_0001_c",
         "2025-10-18_22-01-10_oxygen3_-13.80_600.00s_0002_c", "2025-10-19_04-21-37_oxygen3_-16.50_600.00s_0005_c", "2025-10-24_23-04-29_oxygen3_-19.80_600.00s_0002_c",
         "2025-10-24_23-39-23_oxygen3_-20.00_600.00s_0005_c", "2025-10-24_23-49-25_oxygen3_-20.00_600.00s_0006_c", "2025-10-25_00-03-54_oxygen3_-20.00_600.00s_0007_c",
         "2026-11-03_18-15-28_oxygen3_0.00_900.00s_0000_c", "2026-08-20_04-09-59_red_3.40_60.00s_0000_c", "2026-08-20_04-11-00_red_4.30_60.00s_0001_c",
         "2026-08-20_04-12-01_red_4.30_60.00s_0002_c", "2026-08-20_04-14-07_red_3.20_60.00s_0003_c", "2026-08-20_04-16-15_red_4.60_60.00s_0004_c",
         "2026-08-20_04-17-17_red_4.10_60.00s_0005_c", "2026-08-20_04-19-19_red_4.50_60.00s_0006_c", "2026-08-20_04-23-59_red_3.40_60.00s_0007_c",
         "2026-08-20_04-25-00_red_2.50_60.00s_0008_c", "2026-08-20_04-27-08_red_2.80_60.00s_0009_c", "2026-08-20_04-28-09_red_3.70_60.00s_0010_c",
         "2026-08-20_04-31-39_red_3.80_60.00s_0011_c", "2026-08-20_04-33-44_red_2.80_60.00s_0012_c", "2026-08-20_04-34-45_red_2.90_60.00s_0013_c",
         "2026-08-20_04-35-46_red_3.30_60.00s_0014_c", "2026-08-20_04-37-54_red_4.00_60.00s_0015_c", "2026-08-20_04-38-55_red_3.50_60.00s_0016_c",
         "2026-08-20_04-41-00_red_3.60_60.00s_0017_c", "2026-08-20_04-42-01_red_3.50_60.00s_0018_c", "2026-08-20_04-47-09_red_3.80_60.00s_0019_c",
         "2026-08-25_05-34-09_red_0.00_60.00s_0010_c", "2026-08-25_05-35-37_red_-0.00_60.00s_0011_c", "2026-08-25_05-36-50_red_0.00_60.00s_0012_c",
         "2026-08-25_05-38-23_red_-0.00_60.00s_0013_c", "2026-08-25_05-39-53_red_0.00_60.00s_0014_c", "2026-08-25_05-41-09_red_0.00_60.00s_0015_c",
         "2026-08-25_05-42-23_red_-0.00_60.00s_0016_c", "2026-08-25_05-43-36_red_0.00_60.00s_0017_c", "2026-08-25_05-45-01_red_-0.00_60.00s_0018_c",
         "2026-08-25_05-46-18_red_-0.00_60.00s_0019_c", "2025-10-18_21-14-41_sulfur_-13.00_600.00s_0004_c", "2025-10-18_21-25-09_sulfur_-13.20_600.00s_0005_c",
         "2025-10-20_21-12-06_sulfur_-15.90_600.00s_0001_c", "2025-10-20_21-22-26_sulfur_-16.00_600.00s_0002_c", "2025-10-20_22-38-47_sulfur_-17.80_600.00s_0003_c",
         "2025-10-20_22-48-48_sulfur_-17.90_600.00s_0004_c", "2025-10-24_00-04-26_sulfur_-20.00_600.00s_0003_c", "2025-10-24_00-20-49_sulfur_-20.00_600.00s_0004_c",
         "2025-10-24_00-31-20_sulfur_-19.90_600.00s_0005_c", "2025-10-25_00-19-20_sulfur_-20.00_600.00s_0000_c", "2025-10-25_00-30-01_sulfur_-20.00_600.00s_0001_c",
         "2025-10-25_00-40-03_sulfur_-20.00_600.00s_0002_c", "2026-08-20_06-04-00_sulfur_2.10_600.00s_0000_c", "2026-08-20_06-15-34_sulfur_4.50_600.00s_0001_c",
         "2026-08-20_06-27-10_sulfur_3.80_600.00s_0002_c", "2026-08-20_06-38-42_sulfur_1.40_600.00s_0003_c", "2026-08-20_06-50-14_sulfur_3.60_600.00s_0004_c",
         "2026-08-20_07-01-48_sulfur_4.60_600.00s_0005_c", "2026-11-16_20-04-46_oxygen3_0.70_900.00s_0000_c", "2026-11-16_20-19-48_oxygen3_-10.00_900.00s_0001_c"
      ]
   },
   process: {
      // v4: BXT non-stellar raised from Ha 0.7 / S2 0.5 / O3 0.4 (v3) for a sharper re-process of the same stacks
      nb: [{ id: "Ha", filter: "halpha_l", bxt: 0.80, nxt: 0.60 }, { id: "S2", filter: "sulfur_l", bxt: 0.60, nxt: 0.80 },
           { id: "O3", filter: "oxygen3_l", bxt: 0.50, nxt: 0.90 }],
      rgb: [["R", "red_s"], ["G", "green_s"], ["B", "blue_s"]],
      ra: 350.2, dec: 61.2, date: "2026-11-11T02:00:00", focal: 440, pixel: 1.88  // plate-solve hints (2x drizzle)
   },
   colour: { nxtL: 0.5, v: { rh: 0.10, gO: 0.0, gS: 0.12, bS: 0.05, kS: 1.0, kO: 1.0, gain: 0.8, lift: 0.30 } },
   // crops and labels by sky position, so they land on the same objects whatever the crop of a stack
   crops: [["bubble", 350.1822, 61.1809, 2700, 1800], ["lobster_claw", 349.1715, 60.7125, 1800, 1350]],
   release: {
      name: "BubbleNebula_SHO_v4",
      circles: [["Bubble Nebula", 350.1822, 61.1809, 5], ["M52", 351.2000, 61.5933, 13]],   // diameter in arcmin
      // [text, RA, Dec, dx, dy]: label anchor = the sky point's pixel + (dx, dy), on dark sky
      labels: [["Bubble Nebula (NGC 7635)", 350.1822, 61.1809, 233, -177], ["M52 (NGC 7654)", 351.2000, 61.5933, 0, 468],
               ["Sh2-157 (Lobster Claw)", 349.1715, 60.7125, -238, -345]]
   }
};

// Local settings: <this script>.local.json, next to it and kept out of git, holds the real folders. It is merged over
// CONFIG: objects key by key, strings and arrays replaced whole. Copy <this script>.local.example.json to start one.
(function () {
   var path = #__FILE__.replace(/\.js$/i, ".local.json");
   if (!File.exists(path))
      throw new Error("no local settings: copy " + path.replace(/\.local\.json$/, ".local.example.json") + " to " + path + " and set your folders");
   function merge(dst, src) {
      for (var k in src) {
         var o = src[k] && typeof src[k] == "object" && !Array.isArray(src[k]);
         if (o && dst[k] && typeof dst[k] == "object" && !Array.isArray(dst[k])) merge(dst[k], src[k]); else dst[k] = src[k];
      }
   }
   merge(CONFIG, JSON.parse(File.readTextFile(path)));
   var left = JSON.stringify(CONFIG).match(/"<[^"]*>"/g);
   if (left) throw new Error(path + " leaves placeholders unset: " + left.join(", "));
})();

// SPCC curves (Optolong R / G / B, Sony IMX533 QE), extracted from PixInsight's filters.xspd
var OPT_R_NAME = "Optolong R";
var OPT_R = "566,0,568,0.004,570,0.007,572,0.011,574,0.028,576,0.055,578,0.15,580,0.245,582,0.541,584,0.814,586,0.975,588,0.976,590,0.976,592,0.977,594,0.978,596,0.978,598,0.979,600,0.979,602,0.98,604,0.98,606,0.981,608,0.98,610,0.979,612,0.978,614,0.981,616,0.984,618,0.982,620,0.98,622,0.978,624,0.98,626,0.984,628,0.982,630,0.979,632,0.978,634,0.98,636,0.981,638,0.98,640,0.98,642,0.981,644,0.982,646,0.983,648,0.982,650,0.981,652,0.984,654,0.988,656,0.99,658,0.989,660,0.988,662,0.987,664,0.986,666,0.985,668,0.987,670,0.99,672,0.989,674,0.98,676,0.976,678,0.975,680,0.97,682,0.929,684,0.73,686,0.532,688,0.333,690,0.177,692,0.107,694,0.056,696,0.039,698,0.022,700,0.017,702,0.014,704,0.01,706,0.007,708,0.007,710,0.007,712,0.007,714,0.006,716,0.006,718,0.006,720,0.006,722,0.006,724,0.007,726,0.007,728,0.007,730,0.007,732,0.008,734,0.007,736,0.007,738,0.007,740,0.006,742,0.006,744,0.006";
var OPT_G_NAME = "Optolong G";
var OPT_G = "464,0,466,0.003,468,0.006,470,0.005,472,0.005,474,0.014,476,0.022,478,0.132,480,0.292,482,0.457,484,0.622,486,0.784,488,0.812,490,0.847,492,0.904,494,0.917,496,0.928,498,0.945,500,0.963,502,0.97,504,0.97,506,0.97,508,0.97,510,0.971,512,0.971,514,0.971,516,0.971,518,0.972,520,0.972,522,0.972,524,0.972,526,0.973,528,0.973,530,0.973,532,0.973,534,0.974,536,0.976,538,0.977,540,0.975,542,0.974,544,0.972,546,0.97,548,0.968,550,0.965,552,0.959,554,0.954,556,0.948,558,0.916,560,0.726,562,0.528,564,0.298,566,0.05,568,0.025,570,0.014,572,0.008,574,0.003,576,0.001,578,0";
var OPT_B_NAME = "Optolong B";
var OPT_B = "374,0.005,376,0.125,378,0.335,380,0.494,382,0.653,384,0.725,386,0.772,388,0.801,390,0.829,392,0.858,394,0.887,396,0.899,398,0.9,400,0.909,402,0.924,404,0.938,406,0.939,408,0.933,410,0.931,412,0.947,414,0.958,416,0.961,418,0.964,420,0.963,422,0.954,424,0.96,426,0.966,428,0.967,430,0.967,432,0.967,434,0.964,436,0.961,438,0.963,440,0.968,442,0.972,444,0.973,446,0.971,448,0.97,450,0.97,452,0.971,454,0.971,456,0.97,458,0.969,460,0.968,462,0.967,464,0.967,466,0.966,468,0.967,470,0.971,472,0.97,474,0.962,476,0.966,478,0.969,480,0.964,482,0.958,484,0.962,486,0.97,488,0.963,490,0.959,492,0.96,494,0.961,496,0.961,498,0.958,500,0.956,502,0.898,504,0.805,506,0.679,508,0.518,510,0.357,512,0.192,514,0.06,516,0.03,518,0.015,520,0.004,522,0.002,524,0";
var QE_533_NAME = "Sony IMX411/455/461/533/571";
var QE_533 = "402,0.7219,404,0.7367,406,0.75,408,0.7618,410,0.7751,412,0.787,414,0.7944,416,0.8018,418,0.8112,420,0.8214,422,0.8343,424,0.8462,426,0.8536,428,0.8595,430,0.8639,432,0.8713,434,0.8757,436,0.8802,438,0.8861,440,0.8905,442,0.895,444,0.8994,446,0.9038,448,0.9068,450,0.9112,452,0.9142,454,0.9172,456,0.9168,458,0.9151,460,0.9134,462,0.9117,464,0.91,466,0.9083,468,0.9066,470,0.9049,472,0.9032,474,0.9015,476,0.8997,478,0.898,480,0.8963,482,0.8946,484,0.8929,486,0.8912,488,0.8876,490,0.8846,492,0.8877,494,0.8904,496,0.893,498,0.8964,500,0.8964,502,0.895,504,0.8945,506,0.8922,508,0.8899,510,0.8876,512,0.8853,514,0.883,516,0.8807,518,0.8784,520,0.8761,522,0.8743,524,0.8728,526,0.8698,528,0.8669,530,0.8624,532,0.858,534,0.855,536,0.8506,538,0.8476,540,0.8432,542,0.8402,544,0.8358,546,0.8328,548,0.8284,550,0.8254,552,0.821,554,0.8166,556,0.8136,558,0.8092,560,0.8062,562,0.8023,564,0.7983,566,0.7944,568,0.7899,570,0.787,572,0.7825,574,0.7781,576,0.7751,578,0.7707,580,0.7663,582,0.7618,584,0.7559,586,0.75,588,0.7441,590,0.7396,592,0.7337,594,0.7278,596,0.7219,598,0.716,600,0.7101,602,0.7056,604,0.6997,606,0.695,608,0.6905,610,0.6852,612,0.6808,614,0.6763,616,0.6719,618,0.6675,620,0.663,622,0.6583,624,0.6553,626,0.6509,628,0.6464,630,0.642,632,0.6376,634,0.6317,636,0.6272,638,0.6213,640,0.6154,642,0.6109,644,0.6036,646,0.5962,648,0.5902,650,0.5843,652,0.5799,654,0.574,656,0.5695,658,0.5636,660,0.5592,662,0.5545,664,0.5504,666,0.5462,668,0.542,670,0.5378,672,0.5328,674,0.5286,676,0.5244,678,0.5203,680,0.5163,682,0.5133,684,0.5089,686,0.5044,688,0.4985,690,0.4926,692,0.4867,694,0.4793,696,0.4719,698,0.4645,700,0.4586,702,0.4541,704,0.4497,706,0.4453,708,0.4408,710,0.4364,712,0.432,714,0.4275,716,0.4216,718,0.4186,720,0.4142,722,0.4127,724,0.4103,726,0.4078,728,0.4053,730,0.4024,732,0.3979,734,0.3935,736,0.3891,738,0.3831,740,0.3802,742,0.3772,744,0.3743,746,0.3713,748,0.3669,750,0.3624,752,0.3595,754,0.3559,756,0.3526,758,0.3494,760,0.3462,762,0.3429,764,0.3397,766,0.3364,768,0.3332,770,0.33,772,0.3267,774,0.3235,776,0.3203,778,0.317,780,0.3138,782,0.3106,784,0.3073,786,0.3041,788,0.3009,790,0.2976,792,0.2937,794,0.2905,796,0.2873,798,0.284,800,0.2808,802,0.2776,804,0.2743,806,0.2731,808,0.2703,810,0.2674,812,0.2646,814,0.2618,816,0.2589,818,0.2561,820,0.2533,822,0.2504,824,0.2476,826,0.2456,828,0.2439,830,0.2433,832,0.2427,834,0.2421,836,0.2416,838,0.2411,840,0.2382,842,0.2322,844,0.2278,846,0.2219,848,0.2175,850,0.2114,852,0.2069,854,0.2023,856,0.1978,858,0.1932,860,0.1918,862,0.1911,864,0.1904,866,0.1897,868,0.189,870,0.1883,872,0.1879,874,0.1834,876,0.179,878,0.1731,880,0.1672,882,0.1612,884,0.1568,886,0.1524,888,0.1479,890,0.1464,892,0.1464,894,0.1464,896,0.1464,898,0.1481,900,0.1494,902,0.1494,904,0.1494,906,0.1464,908,0.1435,910,0.1391,912,0.1346,914,0.1302,916,0.1257,918,0.1228,920,0.1183,922,0.1139,924,0.1109,926,0.1093,928,0.1085,930,0.108,932,0.108,934,0.108,936,0.108,938,0.108,940,0.1058,942,0.1039,944,0.1021,946,0.0998,948,0.0958,950,0.0918,952,0.0888,954,0.0828,956,0.0769,958,0.074,960,0.0714,962,0.0695,964,0.0677,966,0.0658,968,0.0651,970,0.0636,972,0.0626,974,0.0616,976,0.0606,978,0.0596,980,0.0586,982,0.0576,984,0.0567,986,0.0557,988,0.0547,990,0.0537,992,0.0527,994,0.0517,996,0.0507";

// ============================================================ common helpers
var WORK = CONFIG.paths.work, STACK = WORK + "/stack", PROC = WORK + "/proc", LOGFILE = WORK + "/pipeline.log", LOGL = [];
function ensureDir(d) { if (!File.directoryExists(d)) File.createDirectory(d, true); }
ensureDir(WORK);
if (File.exists(LOGFILE)) LOGL = File.readTextFile(LOGFILE).split("\n").filter(function (s) { return s.length; });
function log(m) { LOGL.push((new Date).toISOString() + "  " + m); try { File.writeTextFile(LOGFILE, LOGL.join("\n") + "\n"); } catch (e) {} }
function stem(p) { return File.extractName(p); }
function listDir(dir, re) {
   var out = [], ff = new FileFind;
   if (ff.begin(dir + "/*")) do { if (!ff.isDirectory && re.test(ff.name)) out.push(dir + "/" + ff.name); } while (ff.next());
   return out.sort();
}
function view(id) { return View.viewById(id); }
function win(id) { return ImageWindow.windowById(id); }
function img(id) { return view(id).image; }
function close(id) { var w = win(id); if (w && !w.isNull) w.forceClose(); }
function closeAll() { for (var w = ImageWindow.windows.length; --w >= 0;) ImageWindow.windows[w].forceClose(); }
function openAs(path, id) {
   if (!File.exists(path)) throw new Error("missing " + path);
   var w = ImageWindow.open(path)[0]; w.mainView.id = id;
   if (w.mainView.id != id) throw new Error(path + " opened as " + w.mainView.id);
   return w.mainView;
}
function save(id, path) { win(id).saveAs(path, false, false, false, false); log("   saved " + path); }
function newWindows(before) {
   var ids = {};
   for (var i = 0; i < before.length; ++i) ids[before[i].mainView.id] = true;
   return ImageWindow.windows.filter(function (w) { return !ids[w.mainView.id]; });
}
function median(a) { var b = a.slice().sort(function (x, y) { return x - y; }), n = b.length; return n ? (n % 2 ? b[(n - 1) / 2] : 0.5 * (b[n / 2 - 1] + b[n / 2])) : 0; }
function mtf(m, x) { if (x <= 0) return 0; if (x >= 1) return 1; return ((m - 1) * x) / ((2 * m - 1) * x - m); }
// auto-stretch parameters: shadows at median - 2.8 MAD, median to target
function autoParams(v, target, channel) {
   var im = v.image;
   if (channel !== undefined) im.selectedChannel = channel;
   var med = im.median(), mad = im.MAD() * 1.4826;
   im.resetSelections();
   var c0 = Math.max(0, med - 2.8 * mad);
   return [c0, mtf(target, (med - c0) / (1 - c0))];
}
function stretch(v, cm) {
   var P = new HistogramTransformation;
   P.H = [[0, 0.5, 1, 0, 1], [0, 0.5, 1, 0, 1], [0, 0.5, 1, 0, 1], [cm[0], cm[1], 1, 0, 1], [0, 0.5, 1, 0, 1]];
   P.executeOn(v, false);
}
// PixelMath on view <target>: one expression, or three (R, G, B); into <newId> (gray / RGB, f32) or in place
function pm(target, exprs, newId, rgb, truncate) {
   var P = new PixelMath;
   if (exprs.length == 1) { P.useSingleExpression = true; P.expression = exprs[0]; }
   else { P.useSingleExpression = false; P.expression = exprs[0]; P.expression1 = exprs[1]; P.expression2 = exprs[2]; }
   P.rescale = false; P.truncate = truncate !== false;
   if (newId) {
      P.createNewImage = true; P.newImageId = newId; P.showNewImage = false;
      P.newImageColorSpace = rgb ? PixelMath.RGB : PixelMath.Gray;
      P.newImageSampleFormat = PixelMath.f32;
   } else P.createNewImage = false;
   P.executeOn(view(target), false);
}
function copy(src, id) { pm(src, ["$T"], id, img(src).numberOfChannels == 3, false); return id; }
// plain pixel copy into a fresh window (geometry processes on a solved window can hang headless)
function copyWindow(src, id) {
   var s = img(src), w = new ImageWindow(s.width, s.height, s.numberOfChannels, 32, true, s.isColor, id);
   w.mainView.beginProcess(); w.mainView.image.assign(s); w.mainView.endProcess();
   return w.mainView;
}
function cropView(v, x0, y0, w, h) {
   var s = v.image, C = new Crop; C.mode = Crop.AbsolutePixels;
   C.leftMargin = -x0; C.topMargin = -y0; C.rightMargin = -(s.width - x0 - w); C.bottomMargin = -(s.height - y0 - h);
   C.executeOn(v, false);
}
function resampleTo(id, w, h, interp) {
   var R = new Resample; R.mode = Resample.AbsolutePixels; R.absoluteMode = Resample.ForceWidthAndHeight;
   R.xSize = w; R.ySize = h; R.interpolation = interp; R.executeOn(view(id), false);
}
// 8-bit PNG (+ JPG review copy: big PNG previews look posterised in some viewers, the files are not)
function savePNG(id, path, jpg) {
   var s = img(id), w = new ImageWindow(s.width, s.height, s.numberOfChannels, 8, false, s.numberOfChannels == 3, "PNG8");
   w.mainView.beginProcess(); w.mainView.image.assign(s); w.mainView.endProcess();
   w.saveAs(path, false, false, false, false);
   if (jpg) w.saveAs(File.changeExtension(path, ".jpg"), false, false, false, false);
   w.forceClose();
   log("   saved " + path + (jpg ? " (+ .jpg)" : ""));
}
function social(src, path, jpg) {
   copyWindow(src, "SOC"); var s = img("SOC"), k = 2048 / Math.max(s.width, s.height);
   resampleTo("SOC", Math.round(s.width * k), Math.round(s.height * k), Resample.Lanczos3);
   savePNG("SOC", path, jpg); close("SOC");
}
function cropPNG(src, cx, cy, w, h, path, jpg) {
   var s = img(src); w = Math.min(w, s.width); h = Math.min(h, s.height);
   var x0 = Math.max(0, Math.min(s.width - w, Math.round(cx - w / 2))), y0 = Math.max(0, Math.min(s.height - h, Math.round(cy - h / 2)));
   cropView(copyWindow(src, "CRP"), x0, y0, w, h);
   savePNG("CRP", path, jpg); close("CRP");
}
function filterOf(name) { return name.split("_")[2]; }
function groupOf(name) {
   var m = name.match(/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_([a-z0-9]+)_[-0-9.]+_([0-9.]+)s_/);
   return m ? m[1] + (parseFloat(m[2]) <= 60 ? "_s" : "_l") : null;
}

// ============================================================ calibrate
function stageCalibrate() {
   var P0 = CONFIG.paths;
   if (!File.exists(P0.bias)) throw new Error("missing bias " + P0.bias);
   CONFIG.calibrate.nights.forEach(function (night) {
      var all = listDir(P0.raw + "/" + night + "/LIGHT", /\.fits$/i), byF = {};
      all.forEach(function (p) { var f = filterOf(stem(p)); (byF[f] = byF[f] || []).push(p); });
      var odir = P0.nightsDir + "/" + night; ensureDir(odir);
      for (var f in byF) {
         var todo = byF[f].filter(function (p) { return !File.exists(odir + "/" + stem(p) + "_c.xisf"); });
         if (!todo.length) { log("calibrate " + night + " " + f + ": done already"); continue; }
         var flat = P0.flats + "/masterFlat_BIN-1_3008x3028_FILTER-" + f + "_mono.xisf";
         if (!File.exists(flat)) { log("calibrate " + night + " " + f + ": NO FLAT " + flat + ", skipped " + todo.length); continue; }
         var P = new ImageCalibration;
         P.enableCFA = false; P.pedestalMode = ImageCalibration.Keyword;
         P.masterBiasEnabled = true; P.masterBiasPath = P0.bias;
         P.masterDarkEnabled = false;
         P.masterFlatEnabled = true; P.masterFlatPath = flat;
         P.calibrateBias = true; P.calibrateDark = true; P.calibrateFlat = false; P.optimizeDarks = false;
         P.outputDirectory = odir; P.outputExtension = ".xisf"; P.outputPrefix = ""; P.outputPostfix = "_c";
         P.outputSampleFormat = ImageCalibration.f32; P.overwriteExistingFiles = false;
         P.onError = ImageCalibration.Continue; P.noGUIMessages = true;
         P.targetFrames = todo.map(function (p) { return [true, p]; });
         P.cosmeticCorrectionLow = false; P.cosmeticCorrectionHigh = true; P.cosmeticHighSigma = 10; P.cosmeticKernelRadius = 1;
         P.evaluateNoise = true; P.evaluateSignal = true;
         P.outputPedestalMode = ImageCalibration.OutputPedestal_Auto; P.autoPedestalLimit = 0.0001;
         P.executeGlobal();
         var made = todo.filter(function (p) { return File.exists(odir + "/" + stem(p) + "_c.xisf"); }).length;
         log("calibrate " + night + " " + f + ": " + made + "/" + todo.length + ", flat " + flat);
      }
   });
}

// ============================================================ blink (read-only)
function measure(files) {
   var rows = [];
   for (var b = 0; b < files.length; b += 60) {
      var P = new SubframeSelector;
      P.routine = SubframeSelector.MeasureSubframes; P.nonInteractive = true; P.fileCache = true;
      P.subframes = files.slice(b, b + 60).map(function (p) { return [true, p, "", ""]; });
      if (!P.executeGlobal()) throw new Error("SubframeSelector failed at batch " + b);
      for (var r = 0; r < P.measurements.length; ++r) {
         var m = P.measurements[r];
         rows.push({ path: m[3], fwhm: m[5], ecc: m[6], psf: m[7], snr: m[9], median: m[10], noise: m[12], stars: m[14] });
      }
      log("   measured " + rows.length + "/" + files.length);
   }
   return rows;
}
function blinkTile(path) {
   var w = ImageWindow.open(path)[0], v = w.mainView;
   var R = new IntegerResample; R.zoomFactor = -6; R.downsamplingMode = IntegerResample.Average; R.executeOn(v, false);
   stretch(v, autoParams(v, 0.25));
   var bmp = v.image.render(); w.forceClose(); return bmp;
}
function stageBlink() {
   var B = CONFIG.blink, out = CONFIG.paths.nightsDir + "/blink-" + B.nights[0]; ensureDir(out);
   var ref = {}, L = File.readLines(B.ref);
   for (var i = 1; i < L.length; ++i) {
      var p = L[i].split(","); if (p.length < 8) continue;
      var f = filterOf(p[0]); ref[f] = ref[f] || { fwhm: [], stars: [], noise: [] };
      ref[f].fwhm.push(+p[1]); ref[f].stars.push(+p[7]); ref[f].noise.push(+p[6]);
   }
   var files = [];
   B.nights.forEach(function (n) { files = files.concat(listDir(CONFIG.paths.nightsDir + "/" + n, /\.xisf$/i)); });
   var rows = measure(files).sort(function (a, b) { return stem(a.path) < stem(b.path) ? -1 : 1; });
   var csv = ["file,fwhm,ecc,stars,median,noise,ref_fwhm,ref_stars,ref_noise,flags"];
   rows.forEach(function (x) {
      var q = ref[filterOf(stem(x.path))], rf = q ? median(q.fwhm) : 0, rs = q ? median(q.stars) : 0, rn = q ? median(q.noise) : 0, fl = [];
      if (x.ecc >= B.maxEcc) fl.push("trailed");
      if (rf && x.fwhm > B.softFwhm * rf) fl.push("soft");
      if (rs && x.stars < B.fewStars * rs) fl.push("few stars");
      if (rn && x.noise > B.noisy * rn) fl.push("noisy");
      x.flags = fl;
      csv.push([stem(x.path), x.fwhm.toFixed(3), x.ecc.toFixed(3), x.stars, x.median.toFixed(5), x.noise.toExponential(3),
                rf.toFixed(3), rs, rn.toExponential(3), fl.join(" ")].join(","));
   });
   File.writeTextFile(out + "/blink.csv", csv.join("\n") + "\n");
   var COLS = 6, tiles = rows.map(function (x) { return blinkTile(x.path); }), tw = tiles[0].width, th = tiles[0].height;
   var nr = Math.ceil(tiles.length / COLS), sheet = new Bitmap(COLS * tw + (COLS + 1) * 4, nr * th + (nr + 1) * 4);
   sheet.fill(0xff282828);
   var G = new Graphics(sheet); G.font = new Font("Arial", 10);
   tiles.forEach(function (t, k) {
      var x = 4 + (k % COLS) * (tw + 4), y = 4 + Math.floor(k / COLS) * (th + 4), q = rows[k];
      G.drawBitmap(x, y, t);
      G.fillRect(x, y, x + tw, y + 40, new Brush(0xff000000));
      G.pen = new Pen(0xffffffff); G.drawText(x + 4, y + 16, stem(q.path).substring(0, 30));
      G.pen = new Pen(q.flags.length ? 0xffff5050 : 0xffb4dcff);
      G.drawText(x + 4, y + 35, "F" + q.fwhm.toFixed(2) + " e" + q.ecc.toFixed(2) + " *" + q.stars + " " + q.flags.join(" "));
   });
   G.end();
   sheet.save(out + "/blink.jpg", 88);
   log("blink: " + rows.length + " subs, " + rows.filter(function (x) { return x.flags.length; }).length + " flagged -> " + out);
}

// ============================================================ file
function stageFile() {
   var P0 = CONFIG.paths, kept = 0, rej = 0;
   CONFIG.file.nights.forEach(function (n) {
      listDir(P0.nightsDir + "/" + n, /\.xisf$/i).forEach(function (p) {
         var s = stem(p), why = null;
         CONFIG.file.rejects.forEach(function (r) { if (s.indexOf(r[0]) == 0) why = r[1]; });
         var dst = (why ? P0.rejected : P0.calibrated) + "/" + s + ".xisf";
         if (!File.exists(dst)) File.copyFile(dst, p);
         if (why) ++rej; else ++kept;
      });
   });
   log("file: " + kept + " kept -> " + P0.calibrated + ", " + rej + " rejected -> " + P0.rejected);
}

// ============================================================ stack
function stackTrim() {
   var S = CONFIG.stack, dir = STACK + "/trimmed"; ensureDir(dir);
   var made = 0, done = 0;
   listDir(CONFIG.paths.calibrated, /_c\.xisf$/i).forEach(function (src) {
      var g = groupOf(stem(src));
      if (!g || !S.groups[g] || S.exclude.indexOf(stem(src)) >= 0) return;
      var dst = dir + "/" + stem(src) + ".xisf";
      if (File.exists(dst)) { ++done; return; }
      var w = ImageWindow.open(src)[0];
      if (w.mainView.image.height != 3028) { log("   trim: skip, height " + w.mainView.image.height + " " + src); w.forceClose(); return; }
      var C = new Crop; C.mode = Crop.AbsolutePixels;
      C.leftMargin = 0; C.rightMargin = 0; C.topMargin = -S.trimTop; C.bottomMargin = -S.trimBottom;
      C.executeOn(w.mainView, false);
      w.saveAs(dst, false, false, false, false); w.forceClose();
      if (++made % 100 == 0) log("   trimmed " + made);
   });
   log("trim: " + made + " trimmed, " + done + " already there");
}
function stackMeasure() {
   var S = CONFIG.stack, SEL = STACK + "/selection.json";
   if (File.exists(SEL)) { log("measure: exists " + SEL); return; }
   var rows;
   if (File.exists(STACK + "/measurements.csv")) {
      rows = File.readLines(STACK + "/measurements.csv").slice(1).filter(function (s) { return s.length; }).map(function (s) {
         var c = s.split(",");
         return { path: STACK + "/trimmed/" + c[0] + ".xisf", fwhm: +c[1], ecc: +c[2], psf: +c[3], snr: +c[4], median: +c[5], noise: +c[6], stars: +c[7] };
      });
   } else {
      rows = measure(listDir(STACK + "/trimmed", /\.xisf$/i));
      File.writeTextFile(STACK + "/measurements.csv", "file,fwhm,ecc,psfSignal,snr,median,noise,stars\n" + rows.map(function (x) {
         return [stem(x.path), x.fwhm, x.ecc, x.psf, x.snr, x.median, x.noise, x.stars].join(",");
      }).join("\n") + "\n");
   }
   // cull per group: FWHM (arcsec) > 1.6x median, eccentricity > maxEcc, stars < 30 % / PSF signal < 15 % of median
   var sel = { keep: {}, drop: [] };
   for (var g in S.groups) {
      var gr = rows.filter(function (x) { return groupOf(stem(x.path)) == g; });
      if (!gr.length) continue;
      gr.forEach(function (x) { x.fwhmAs = x.fwhm * S.scale["default"]; });
      var mf = median(gr.map(function (x) { return x.fwhmAs; })), ms = median(gr.map(function (x) { return x.stars; })), mp = median(gr.map(function (x) { return x.psf; }));
      var keep = [];
      gr.forEach(function (x) {
         var why = [];
         if (x.fwhmAs > 1.6 * mf) why.push("fwhm " + x.fwhmAs.toFixed(2) + "\" vs " + mf.toFixed(2) + "\"");
         if (x.ecc > S.maxEcc) why.push("ecc " + x.ecc.toFixed(2));
         if (x.stars < 0.30 * ms) why.push("stars " + x.stars + " vs " + ms);
         if (x.psf < 0.15 * mp) why.push("psfSignal " + x.psf.toFixed(4) + " vs " + mp.toFixed(4));
         if (why.length) sel.drop.push(stem(x.path) + "  " + why.join(", ")); else keep.push(x);
      });
      keep.sort(function (a, b) { return b.psf - a.psf; });
      sel.keep[g] = keep.map(function (x) { return x.path; });
      log("measure " + g + ": keep " + keep.length + "/" + gr.length + " (median FWHM " + mf.toFixed(2) + "\", stars " + ms + ")");
   }
   var cand = sel.keep[S.refGroup].filter(function (p) { return stem(p).indexOf(S.refNight) == 0; });
   sel.reference = (cand.length ? cand : sel.keep[S.refGroup])[0];
   File.writeTextFile(SEL, JSON.stringify(sel, null, 1));
   File.writeTextFile(STACK + "/dropped.txt", sel.drop.join("\n") + "\n");
   log("measure: " + sel.drop.length + " dropped; reference " + sel.reference);
}
function selection() { return JSON.parse(File.readTextFile(STACK + "/selection.json")); }
function regDir(g) { return STACK + "/registered/" + g; }
function registered(g) { return listDir(regDir(g), /_r\.xisf$/); }
function stackRegister() {
   var sel = selection();
   for (var g in CONFIG.stack.groups) {
      if (!sel.keep[g]) continue;
      var dir = regDir(g); ensureDir(dir);
      var targets = sel.keep[g].filter(function (p) { return !File.exists(dir + "/" + stem(p) + "_r.xisf"); }).map(function (p) { return [true, true, p]; });
      log("register " + g + ": " + sel.keep[g].length + " frames, " + targets.length + " to register");
      if (!targets.length) continue;
      var SA = new StarAlignment;
      SA.structureLayers = 5; SA.noiseLayers = 0; SA.hotPixelFilterRadius = 1; SA.sensitivity = 0.50;
      SA.peakResponse = 0.50; SA.brightThreshold = 3.00; SA.maxStarDistortion = 0.60;
      SA.distortionCorrection = CONFIG.stack.distortion; SA.rbfType = StarAlignment.DDMThinPlateSpline;
      SA.maxSplinePoints = 4000; SA.splineOrder = 2; SA.splineSmoothness = 0.005;
      SA.matcherTolerance = 0.05; SA.ransacTolerance = 1.90; SA.ransacMaxIterations = 2000;
      SA.maxStars = 0; SA.fitPSF = StarAlignment.FitPSF_DistortionOnly; SA.psfTolerance = 0.50;
      SA.useTriangles = false; SA.polygonSides = 5; SA.descriptorsPerStar = 20;
      SA.mode = StarAlignment.RegisterMatch; SA.writeKeywords = true;
      SA.generateMasks = false; SA.generateDrizzleData = true; SA.generateDistortionMaps = false;
      SA.inheritAstrometricSolution = true; SA.pixelInterpolation = StarAlignment.Auto;
      SA.clampingThreshold = 0.30; SA.outputExtension = ".xisf"; SA.outputPostfix = "_r";
      SA.outputSampleFormat = StarAlignment.f32;
      SA.referenceImage = sel.reference; SA.referenceIsFile = true;
      SA.targets = targets; SA.outputDirectory = dir;
      SA.overwriteExistingFiles = false; SA.onError = StarAlignment.Continue;
      SA.executeGlobal();
      log("register " + g + ": " + registered(g).length + "/" + sel.keep[g].length + " registered");
   }
}
function saveResult(windows, mainPath, prefix) {
   var dir = mainPath.substring(0, mainPath.lastIndexOf("/")), mainDone = false;
   windows.forEach(function (w) {
      var id = w.mainView.id, byProduct = /rejection|weight|slope|low|high/i.test(id);
      var path = (!byProduct && !mainDone) ? mainPath : dir + "/" + prefix + "_" + id + ".xisf";
      if (path == mainPath) mainDone = true;
      w.saveAs(path, false, false, false, false); log("   saved " + path); w.forceClose();
   });
   if (!mainDone) log("   WARNING: no main result window for " + mainPath);
}
// LN references: the 12 best registered frames by PSF signal
function stackReferences() {
   var sel = selection(); ensureDir(STACK + "/ln-reference");
   for (var g in CONFIG.stack.groups) {
      if (!sel.keep[g]) continue;
      var refPath = STACK + "/ln-reference/ln-reference-" + g + ".xisf";
      if (File.exists(refPath)) continue;
      var frames = [];
      for (var k = 0; k < sel.keep[g].length && frames.length < 12; ++k) {
         var r = regDir(g) + "/" + stem(sel.keep[g][k]) + "_r.xisf";
         if (File.exists(r)) frames.push(r);
      }
      if (frames.length < 3) { log("reference " + g + ": only " + frames.length + " frames, skipped"); continue; }
      var II = new ImageIntegration;
      II.images = frames.map(function (p) { return [true, p, "", ""]; });
      II.combination = ImageIntegration.Average; II.weightMode = ImageIntegration.PSFSignalWeight;
      II.normalization = ImageIntegration.AdditiveWithScaling;
      II.rejection = frames.length >= 8 ? ImageIntegration.Rejection_ESD : ImageIntegration.PercentileClip;
      II.rejectionNormalization = ImageIntegration.Scale; II.esdOutliersFraction = 0.30;
      II.rangeClipLow = true; II.rangeLow = 0.00005;
      II.generateRejectionMaps = false; II.generateDrizzleData = false; II.evaluateSNR = false;
      var before = ImageWindow.windows; II.executeGlobal();
      saveResult(newWindows(before), refPath, "ln-reference-" + g);
   }
}
function stackLN() {
   for (var g in CONFIG.stack.groups) {
      var frames = registered(g), ref = STACK + "/ln-reference/ln-reference-" + g + ".xisf";
      if (frames.length < 3 || !File.exists(ref)) continue;
      var dir = STACK + "/ln-data/" + g; ensureDir(dir);
      var todo = frames.filter(function (p) { return !File.exists(dir + "/" + stem(p) + ".xnml"); }).map(function (p) { return [true, p]; });
      if (!todo.length) continue;
      var LN = new LocalNormalization;
      LN.scale = 1024; LN.scaleEvaluationMethod = LocalNormalization.ScaleEvaluationMethod_PSFSignal;
      LN.referencePathOrViewId = ref; LN.referenceIsView = false; LN.targetItems = todo;
      LN.generateNormalizedImages = LocalNormalization.GenerateNormalizedImages_Never; LN.generateNormalizationData = true;
      LN.outputDirectory = dir; LN.overwriteExistingFiles = false; LN.onError = LocalNormalization.OnError_Continue; LN.noGUIMessages = true;
      LN.executeGlobal();
      log("LN " + g + ": " + todo.length + " normalized");
   }
}
// only frames in the current selection, with LN and drizzle data
function lnItems(g) {
   var kept = {}; (selection().keep[g] || []).forEach(function (p) { kept[stem(p) + "_r"] = true; });
   var dir = STACK + "/ln-data/" + g, out = [];
   registered(g).filter(function (p) { return kept[stem(p)]; }).forEach(function (p) {
      var x = dir + "/" + stem(p) + ".xnml", d = File.changeExtension(p, ".xdrz");
      if (File.exists(x) && File.exists(d)) out.push([p, d, x]); else log("   skip (no LN or drizzle data): " + p);
   });
   return out;
}
function stackIntegrate() {
   ensureDir(STACK + "/masters");
   for (var g in CONFIG.stack.groups) {
      var master = STACK + "/masters/integration-ln-" + g + ".xisf";
      if (File.exists(master)) continue;
      var items = lnItems(g), n = items.length;
      if (n < 3) continue;
      var II = new ImageIntegration;
      II.images = items.map(function (x) { return [true, x[0], x[1], x[2]]; });
      II.combination = ImageIntegration.Average; II.weightMode = ImageIntegration.PSFSignalWeight;
      II.normalization = ImageIntegration.LocalNormalization;
      // percentile clipping on few frames rejects star cores in every frame (drizzle zero holes): sigma clipping from 6
      II.rejection = n >= 15 ? ImageIntegration.Rejection_ESD : n >= 6 ? ImageIntegration.WinsorizedSigmaClip : ImageIntegration.PercentileClip;
      II.rejectionNormalization = ImageIntegration.LocalRejectionNormalization;
      II.esdOutliersFraction = 0.10; II.esdAlpha = 0.05;
      if (n < 6) { II.pcClipLow = 0.5; II.pcClipHigh = 0.3; }
      II.rangeClipLow = true; II.rangeLow = 0.00005;
      II.generateRejectionMaps = true; II.generateDrizzleData = true; II.evaluateSNR = true;
      var before = ImageWindow.windows; II.executeGlobal();
      log("integrate " + g + ": " + n + " frames");
      saveResult(newWindows(before), master, "integration-ln-" + g);
   }
}
function stackDrizzle() {
   for (var g in CONFIG.stack.groups) {
      var master = STACK + "/masters/drizzle2x-ln-" + g + ".xisf";
      if (File.exists(master) || !File.exists(STACK + "/masters/integration-ln-" + g + ".xisf")) continue;
      var items = lnItems(g);
      if (items.length < 3) continue;
      var DI = new DrizzleIntegration;
      DI.inputData = items.map(function (x) { return [true, x[1], x[2]]; });
      DI.scale = 2.0; DI.dropShrink = CONFIG.stack.groups[g]; DI.kernelFunction = DrizzleIntegration.Kernel_Square;
      DI.enableRejection = true; DI.enableImageWeighting = true; DI.enableSurfaceSplines = true;
      DI.enableLocalDistortion = true; DI.enableLocalNormalization = true; DI.onError = DrizzleIntegration.Continue;
      var before = ImageWindow.windows; DI.executeGlobal();
      log("drizzle " + g + ": " + items.length + " frames, drop shrink " + CONFIG.stack.groups[g]);
      saveResult(newWindows(before), master, "drizzle2x-ln-" + g);
   }
}
function stageStack() {
   ensureDir(STACK);
   [["trim", stackTrim], ["measure", stackMeasure], ["register", stackRegister], ["references", stackReferences],
    ["localnormalization", stackLN], ["integrate", stackIntegrate], ["drizzle", stackDrizzle]].forEach(function (s) {
      log("--- stack: " + s[0]); closeAll(); s[1]();
   });
}

// ============================================================ crop: common well-covered area
// a pixel counts when every narrowband drizzle weight >= 0.6x its median (RGB >= 0.3x); the box shrinks from the
// worst edge until every edge row / column is >= 99.9 % covered, then a 24 px margin
function stageCrop() {
   var terms = [], groups = Object.keys(CONFIG.stack.groups);
   groups.forEach(function (g, i) {
      var v = openAs(STACK + "/masters/drizzle2x-ln-" + g + "_drizzle_weights.xisf", "W" + i);
      var frac = (["red", "green", "blue", "lum"].indexOf(g.replace(/_[sl]$/, "")) >= 0) ? 0.3 : 0.6;
      terms.push("W" + i + " >= " + (frac * v.image.median()));
   });
   pm("W0", ["iif(" + terms.join(" && ") + ", 1, 0)"], "VALID", false);
   var im = img("VALID"), W = im.width, H = im.height, t = 0, b = H, l = 0, r = W;
   function cover(x0, y0, x1, y1) { im.selectedRect = new Rect(x0, y0, x1, y1); var m = im.mean(); im.resetSelections(); return m; }
   for (;;) {
      var e = { t: cover(l, t, r, t + 1), b: cover(l, b - 1, r, b), l: cover(l, t, l + 1, b), r: cover(r - 1, t, r, b) }, worst = "t";
      for (var k in e) if (e[k] < e[worst]) worst = k;
      if (e[worst] >= 0.999) break;
      if (worst == "t") ++t; else if (worst == "b") --b; else if (worst == "l") ++l; else --r;
   }
   t += 24; l += 24; b -= 24; r -= 24;
   if ((b - t) % 2) --b;
   if ((r - l) % 2) --r;
   ensureDir(PROC);
   var c = { left: l, top: t, right: W - r, bottom: H - b, width: r - l, height: b - t, full: [W, H] };
   File.writeTextFile(PROC + "/crop.json", JSON.stringify(c) + "\n");
   log("crop: " + JSON.stringify(c));
}

// ============================================================ process: linear NB, stretch, stars; solve; SPCC
function configureGaia(release, paths) {
   var G = new Gaia; G.command = "configure"; G.dataRelease = release;
   G.databaseFilePaths = paths.map(function (p) { return [p]; }); G.executeGlobal();
}
function starless(v, starsId) {
   var before = ImageWindow.windows;
   var P = new StarXTerminator; P.remove_stars = true; P.output_stars = !!starsId; P.unscreen = !!starsId; P.executeOn(v, false);
   if (!starsId) return null;
   var nw = newWindows(before);
   if (!nw.length) throw new Error("no stars image for " + v.id);
   nw[0].mainView.id = starsId; return nw[0].mainView;
}
function linearFit(v, refId) { var P = new LinearFit; P.referenceViewId = refId; P.rejectLow = 0.0; P.rejectHigh = 0.92; P.executeOn(v, false); }
function stageProcess() {
   var C = CONFIG.process, crop = JSON.parse(File.readTextFile(PROC + "/crop.json"));
   ensureDir(PROC + "/linear"); ensureDir(PROC + "/stretched"); ensureDir(PROC + "/spcc");
   configureGaia(Gaia.DataRelease_3, CONFIG.paths.gaiaDR3);
   var sp = [];
   for (var n = 1; n <= CONFIG.paths.gaiaDR3SPCount; ++n) sp.push(CONFIG.paths.gaiaDR3SP.replace("%02d", (n < 10 ? "0" : "") + n));
   configureGaia(Gaia.DataRelease_3_SP, sp);
   var cropIt = function (v) { cropView(v, crop.left, crop.top, crop.width, crop.height); };
   // ---- narrowband, linear: crop, ABE 1, BlurXTerminator, NoiseXTerminator
   C.nb.forEach(function (c) {
      var v = openAs(STACK + "/masters/drizzle2x-ln-" + c.filter + ".xisf", c.id);
      cropIt(v);
      var A = new AutomaticBackgroundExtractor; A.polyDegree = 1; A.targetCorrection = AutomaticBackgroundExtractor.Correction_Subtract;
      A.normalize = true; A.discardModel = true; A.replaceTarget = true; A.executeOn(v, false);
      var B = new BlurXTerminator; B.correct_only = false; B.sharpen_stars = 0.25; B.adjust_star_halos = 0.0;
      B.auto_nonstellar_psf = true; B.sharpen_nonstellar = c.bxt; B.executeOn(v, false);
      var N = new NoiseXTerminator; N.denoise = c.nxt; N.denoise_intensity = c.nxt; N.enable_color_separation = false;
      N.enable_frequency_separation = false; N.detail = 0.15; N.executeOn(v, false);
      save(c.id, PROC + "/linear/" + c.id + "_crop_abe_bxt_nxt.xisf");
      log(c.id + ": crop + ABE + BXT(" + c.bxt + ") + NXT(" + c.nxt + "), " + v.image.width + "x" + v.image.height);
   });
   // ---- linked stretch from O3 (Ha, S2 linear-fitted to it); Ha luminance with its own stretch; starless
   copyWindow("Ha", "L");
   linearFit(view("Ha"), "O3"); linearFit(view("S2"), "O3");
   var cmO = autoParams(view("O3"), 0.12);
   ["Ha", "S2", "O3"].forEach(function (id) { stretch(view(id), cmO); });
   stretch(view("L"), autoParams(view("L"), 0.14));
   log("stretch: linked S/H/O from O3 (c0 " + cmO[0].toFixed(5) + ", m " + cmO[1].toFixed(5) + ")");
   ["Ha", "S2", "O3", "L"].forEach(function (id) { starless(view(id), null); save(id, PROC + "/stretched/" + id + "_starless.xisf"); close(id); });
   // ---- linear RGB: crop, ABE 2, combine, BlurXTerminator (stars only) -> RGBlin with plate-solving hints
   C.rgb.forEach(function (c) {
      var v = openAs(STACK + "/masters/drizzle2x-ln-" + c[1] + ".xisf", c[0]); cropIt(v);
      var A = new AutomaticBackgroundExtractor; A.polyDegree = 2; A.targetCorrection = AutomaticBackgroundExtractor.Correction_Subtract;
      A.normalize = true; A.discardModel = true; A.replaceTarget = true; A.executeOn(v, false);
   });
   var P = new PixelMath; P.useSingleExpression = false; P.expression = "R"; P.expression1 = "G"; P.expression2 = "B";
   P.rescale = false; P.truncate = true; P.createNewImage = true; P.newImageId = "RGBlin"; P.newImageColorSpace = PixelMath.RGB;
   P.executeOn(view("G"), false);
   // BXT on the colour image, not per channel: it then matches the R / G / B star profiles to each other. Per channel
   // it could not, and the triplet's soft red left warm halos round bright stars (purple on the Bubble's blue gas)
   var B = new BlurXTerminator; B.correct_only = false; B.sharpen_stars = 0.30; B.adjust_star_halos = 0.0;
   B.auto_nonstellar_psf = true; B.sharpen_nonstellar = 0.0; B.executeOn(view("RGBlin"), false);
   var w = win("RGBlin");
   var override = { "FOCALLEN": "" + C.focal, "XPIXSZ": "" + C.pixel, "YPIXSZ": "" + C.pixel, "XBINNING": "1", "YBINNING": "1",
                    "RA": "" + C.ra, "DEC": "" + C.dec, "DATE-OBS": "'" + C.date + "'", "EQUINOX": "2000.0" };
   var kw = win("G").keywords.filter(function (k) { return !(k.name in override) && k.name != "OBJCTRA" && k.name != "OBJCTDEC"; });
   for (var k in override) kw.push(new FITSKeyword(k, override[k], "set for plate solving (2x drizzle)"));
   w.keywords = kw; w.show(); w.bringToFront();
   ["R", "G", "B"].forEach(close);
   // ---- plate solve (ImageSolver library; catalogue settings come from the instance's ImageSolver settings)
   var S = new ImageSolver;
   S.initialize(w, false);
   var md = S.metadata;
   md.ra = C.ra; md.dec = C.dec; md.focal = C.focal; md.xpixsz = C.pixel; md.useFocal = true;
   md.resolution = md.ResolutionFromFocal(md.focal);
   md.observationTime = new Date(C.date + "Z");
   md.width = w.mainView.image.width; md.height = w.mainView.image.height;
   S.solveImage(w);
   if (!w.hasAstrometricSolution) throw new Error("plate solving failed");
   log("plate solution: " + w.astrometricSolutionSummary().split("\n").filter(function (s) { return /Resolution|Rotation|Image center/i.test(s); }).join(" | "));
   // ---- SPCC broadband, linked stretch, RGB star layer
   var Q = new SpectrophotometricColorCalibration;
   Q.applyCalibration = true; Q.narrowbandMode = false;
   Q.deviceQECurve = QE_533; Q.deviceQECurveName = QE_533_NAME;
   Q.redFilterTrCurve = OPT_R; Q.redFilterName = OPT_R_NAME;
   Q.greenFilterTrCurve = OPT_G; Q.greenFilterName = OPT_G_NAME;
   Q.blueFilterTrCurve = OPT_B; Q.blueFilterName = OPT_B_NAME;
   Q.neutralizeBackground = true; Q.generateGraphs = false; Q.generateStarMaps = false;
   Q.generateTextFiles = true; Q.outputDirectory = PROC + "/spcc";
   if (!Q.executeOn(view("RGBlin"), false)) throw new Error("SPCC failed");
   save("RGBlin", PROC + "/linear/RGB_linear_spcc.xisf");
   pm("RGBlin", ["$T[0]", "$T[1]", "$T[2]"], "RGBstr", true);
   stretch(view("RGBstr"), autoParams(view("RGBstr"), 0.10, 1));
   save("RGBstr", PROC + "/stretched/RGB_spcc_stretched.xisf");
   var st = starless(view("RGBstr"), "RGBSTARS");
   save("RGBSTARS", PROC + "/stretched/RGB_stars_spcc.xisf");
   save("RGBstr", PROC + "/stretched/RGB_starless.xisf");
}

// ============================================================ colour
function blur(id, sigma) {
   var P = new Convolution; P.mode = Convolution.Parametric; P.sigma = sigma; P.shape = 2; P.aspectRatio = 1; P.rotationAngle = 0;
   P.executeOn(view(id), false);
}
function blurred(src, sigma, id) { copy(src, id); blur(id, sigma); return id; }
function quarter(src, id, mode) {
   copy(src, id);
   var P = new IntegerResample; P.zoomFactor = -4; P.downsamplingMode = mode || IntegerResample.Average; P.executeOn(view(id), false);
   return id;
}
function samples(id, step, ch) {
   var im = img(id), w = im.width, row = new Float32Array(w), out = [];
   for (var y = 0; y < im.height; y += step) {
      im.getSamples(row, new Rect(0, y, w, y + 1), ch || 0);
      for (var x = 0; x < w; x += step) out.push(row[x]);
   }
   return Float32Array.from(out);
}
function pct(sorted, p) { return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p / 100 * (sorted.length - 1))))]; }
function sorted(a) { var b = Float32Array.from(a); b.sort(); return b; }
function sxt(id) { var P = new StarXTerminator; P.remove_stars = true; P.output_stars = false; P.unscreen = false; P.executeOn(view(id), false); }
// lifted luminance: s0 = sky + 1 noise from 32 px blocks (median / MAD), midtones above s0
function liftedL(V) {
   var L = openAs(PROC + "/stretched/L_starless.xisf", "L0").image, b = 32, meds = [], mads = [];
   for (var y = 0; y + b <= L.height; y += b)
      for (var x = 0; x + b <= L.width; x += b) {
         L.selectedRect = new Rect(x, y, x + b, y + b); meds.push(L.median()); mads.push(1.4826 * L.MAD());
      }
   L.resetSelections();
   var thr = pct(sorted(meds), 10), lm = [], ln = [];
   for (var i = 0; i < meds.length; ++i) if (meds[i] <= thr) { lm.push(meds[i]); ln.push(mads[i]); }
   var s0 = median(lm) + median(ln);
   log("lift: s0 " + s0.toFixed(5) + " (sky " + median(lm).toFixed(5) + "), midtones " + V.lift);
   pm("L0", ["iif($T > " + s0 + ", " + s0 + " + (1 - " + s0 + ")*mtf(" + V.lift + ", ($T - " + s0 + ")/(1 - " + s0 + ")), $T)"], null);
}
// superluminance: Ha (in units of its structure scale) + O3 / S2 1.5-25 px band-pass detail, each soft-thresholded at
// 2x its dark-sky noise, then tone-matched to the lifted L with a quantile curve (CurvesTransformation)
function superlum(V) {
   var chans = [["Ha", 1], ["O3", 0.40], ["S2", 0.25]];
   chans.forEach(function (c) { openAs(PROC + "/stretched/" + c[0] + "_starless.xisf", "s" + c[0]); });
   quarter("L0", "Lq"); blur("Lq", 4);
   var lq = samples("Lq", 1), lqs = sorted(lq), nebT = pct(lqs, 60), darkT = pct(lqs, 15), st = {};
   chans.forEach(function (ch) {
      var c = ch[0];
      quarter("s" + c, "q" + c); blurred("q" + c, 1, "q1"); blurred("q" + c, 8, "q8");
      pm("q1", ["q1 - q8"], "qb", false, false);
      var bb = samples("qb", 1), s = 0, s2 = 0, n = 0;
      for (var k = 0; k < bb.length; ++k) if (lq[k] > nebT) { s += bb[k]; s2 += bb[k] * bb[k]; ++n; }
      st[c] = Math.sqrt(s2 / n - (s / n) * (s / n));
      ["q" + c, "q1", "q8", "qb"].forEach(close);
   });
   log("superlum: structure scales " + JSON.stringify(st));
   var expr = "(sHa - " + img("sHa").median() + ")/" + st.Ha;
   copy("Lq", "darkq"); pm("darkq", ["iif($T < " + darkT + ", 1, 0)"], null);
   for (var i = 1; i < chans.length; ++i) {
      var c = chans[i][0], k = chans[i][1];
      blurred("s" + c, 1.5, "bp" + c); blurred("s" + c, 25, "g25");
      pm("bp" + c, ["(bp" + c + " - g25)/" + st[c]], null, false, false);
      close("g25");
      quarter("bp" + c, "bpq", IntegerResample.Median);
      var v = samples("bpq", 1), dm = samples("darkq", 1), d = [];
      for (var j = 0; j < v.length; ++j) if (dm[j] > 0.5) d.push(v[j]);
      var md = median(d), dev = d.map(function (x) { return Math.abs(x - md); }), tau = 2.0 * 1.4826 * median(dev);
      close("bpq");
      log("superlum: " + c + " band-pass (1.5-25 px) at " + k + ", shrink " + tau.toFixed(4));
      expr += " + " + k + "*sign(bp" + c + ")*max(abs(bp" + c + ") - " + tau + ", 0)";
   }
   pm("sHa", [expr], "SUP", false, false);
   var su = sorted(samples("SUP", 3)), ls = sorted(samples("L0", 3)), lo = pct(su, 0), hi = pct(su, 100);
   pm("SUP", ["($T - (" + lo + "))/(" + (hi - lo) + ")"], null);
   var pts = [], lastx = -1;
   for (var p = 0; p <= 100; p += 1) {
      var x = (pct(su, p) - lo) / (hi - lo), y = pct(ls, p);
      if (x > lastx + 1e-6) { pts.push([x, y]); lastx = x; }
   }
   if (pts[0][0] > 0) pts.unshift([0, pts[0][1]]);
   if (pts[pts.length - 1][0] < 1) pts.push([1, pts[pts.length - 1][1]]);
   var C = new CurvesTransformation; C.K = pts; C.Kt = CurvesTransformation.Linear; C.executeOn(view("SUP"), false);
   chans.forEach(function (c) { close("s" + c[0]); close("bp" + c[0]); });
   close("Lq"); close("darkq");
   save("SUP", PROC + "/stretched/L_superlum_pjsr_" + V.lift + ".xisf");
}
// colour map: StarXTerminator on the linear S2 / Ha / O3, quarter resolution, sky-subtracted, normalised to Ha's bright
// gas, despeckled, signal-adaptive smoothing, mixed R = (1-rh)S + rh H, G = (1-gO)H + gO O + gS S, B = (1-bS)O + bS S,
// kept at a fixed reference brightness (hue and chroma only)
function colourMap(V) {
   var n = ["S2", "Ha", "O3"];
   n.forEach(function (c) {
      openAs(PROC + "/linear/" + c + "_crop_abe_bxt_nxt.xisf", "lin" + c); sxt("lin" + c);
      quarter("lin" + c, "c" + c); close("lin" + c); blur("c" + c, 2);
   });
   pm("cS2", ["cS2 + cHa + cO3"], "tot", false, false); blur("tot", 4);
   var tot = samples("tot", 2), tT = pct(sorted(tot), 8), sky = {};
   n.forEach(function (c) {
      var v = samples("c" + c, 2), d = [];
      for (var j = 0; j < v.length; ++j) if (tot[j] < tT) d.push(v[j]);
      sky[c] = median(d); pm("c" + c, ["max($T - " + sky[c] + ", 0)"], null);
   });
   pm("cS2", ["cS2 + cHa + cO3"], "sig", false, false); blurred("sig", 3, "sig3");
   var s3 = samples("sig3", 1), litT = pct(sorted(s3), 70), p = {};
   n.forEach(function (c) {
      var v = samples("c" + c, 1), l = [];
      for (var j = 0; j < v.length; ++j) if (s3[j] > litT) l.push(v[j]);
      p[c] = pct(sorted(l), 99.5);
   });
   log("colour: sky " + JSON.stringify(sky) + "; normalise S2 x" + (p.Ha / p.S2).toFixed(2) + ", O3 x" + (p.Ha / p.O3).toFixed(2));
   pm("cS2", ["$T*" + V.kS * p.Ha / p.S2], null, false, false);
   pm("cO3", ["$T*" + V.kO * p.Ha / p.O3], null, false, false);
   var sigT = pct(sorted(samples("sig", 1)), 92);
   pm("sig", ["min(max($T/" + sigT + ", 0), 1)^1.5"], "aw", false);
   n.forEach(function (c0) {
      var c = "c" + c0, nb = [];
      for (var dy = -1; dy <= 1; ++dy) for (var dx = -1; dx <= 1; ++dx) nb.push("pixel($T, x()+" + dx + ", y()+" + dy + ")");
      pm(c, ["med(" + nb.join(",") + ")"], null, false, false);
      blurred(c, 1.5, c + "f"); blurred(c, 20, c + "b");
      pm(c, ["aw*" + c + "f + (1 - aw)*" + c + "b"], null, false, false);
      close(c + "f"); close(c + "b");
   });
   var R = (1 - V.rh) + "*cS2 + " + V.rh + "*cHa", G = (1 - V.gO) + "*cHa + " + V.gO + "*cO3 + " + V.gS + "*cS2", B = (1 - V.bS) + "*cO3 + " + V.bS + "*cS2";
   pm("cHa", [R, G, B], "MIX", true, false);
   pm("MIX", ["$T[0]/max($T[0],$T[1],$T[2],1e-9)*0.8", "$T[1]/max($T[0],$T[1],$T[2],1e-9)*0.8", "$T[2]/max($T[0],$T[1],$T[2],1e-9)*0.8"], null);
   blur("MIX", 1.5);
   ["cS2", "cHa", "cO3", "tot", "sig", "sig3", "aw"].forEach(close);
   resampleTo("MIX", img("SUP").width, img("SUP").height, Resample.BicubicSpline);
}
// purple / magenta to near-neutral, continuous hue curve, chroma faded into the sky with the (smoothed) lightness,
// NoiseXTerminator on the lightness, LRGBCombination, SPCC stars screened on
function colourFinish(V, sky, name) {
   var CS = new ColorSaturation;
   CS.HS = [[0, 0], [0.70, 0], [0.76, -0.7], [0.81, -0.95], [0.88, -0.7], [0.94, 0], [1, 0]]; CS.HSt = ColorSaturation.Linear; CS.hueShift = 0;
   CS.executeOn(view("MIX"), false);
   var H = new CurvesTransformation;
   // blue leans azure (0.667 -> 0.625): pale O3 round BD+60 2522 read lavender at 0.645
   H.H = [[0, 0], [0.58, 0.58], [0.62, 0.605], [0.67, 0.625], [0.72, 0.65], [0.76, 0.68], [0.81, 0.81], [0.88, 0.96], [0.94, 0.99], [1, 1]]; H.Ht = CurvesTransformation.Linear;
   H.executeOn(view("MIX"), false);
   blurred("SUP", 4, "Lsm");
   var f = "min(max((Lsm - (" + (sky + 0.015) + "))/0.32, 0), 1)^1.4", q = "(1 - 0.55*(1 - min(max((Lsm - (" + (sky + 0.03) + "))/0.22, 0), 1)))";
   var F = V.gain + "*(" + f + ")^0.8*" + q, Y = "(0.2126*$T[0] + 0.7152*$T[1] + 0.0722*$T[2])";
   pm("MIX", [0, 1, 2].map(function (c) { return Y + " + " + F + "*($T[" + c + "] - " + Y + ")"; }), null);
   close("Lsm");
   if (CONFIG.colour.nxtL) {
      var N = new NoiseXTerminator; N.denoise = CONFIG.colour.nxtL; N.enable_frequency_separation = false; N.detail = 0.15;
      N.executeOn(view("SUP"), false);
   }
   var L = new LRGBCombination;
   L.channels = [[false, "", 1], [false, "", 1], [false, "", 1], [true, "SUP", 1]];
   L.mL = 0.5; L.mc = 0.5; L.clipHighlights = true; L.noiseReduction = false;
   L.executeOn(view("MIX"), false);
   save("MIX", PROC + "/colour/" + name + "_starless.xisf");
   openAs(PROC + "/stretched/RGB_stars_spcc.xisf", "STARS");
   pm("MIX", ["~((~$T)*(~STARS))"], null);
   close("STARS");
   save("MIX", PROC + "/colour/" + name + ".xisf");
}
function stageColour() {
   var V = CONFIG.colour.v, name = colourName();
   ensureDir(PROC + "/colour");
   log("colour: " + JSON.stringify(V) + ", NXT on lightness " + CONFIG.colour.nxtL);
   liftedL(V);
   var sky = pct(sorted(samples("L0", 8)), 10);
   superlum(V);
   colourMap(V);
   colourFinish(V, sky, name);
}
function colourName() { return CONFIG.name + "_colour"; }

// ============================================================ finish: review copies
function stageFinish() {
   var out = PROC + "/final", name = colourName().replace(/_colour$/, ""); ensureDir(out);
   var ref = ImageWindow.open(PROC + "/linear/RGB_linear_spcc.xisf")[0];
   [["", ""], ["_starless", "_starless"]].forEach(function (s) {
      var t = ImageWindow.open(PROC + "/colour/" + colourName() + s[0] + ".xisf")[0]; t.mainView.id = "FIN";
      if (t.mainView.image.width != ref.mainView.image.width || t.mainView.image.height != ref.mainView.image.height) throw new Error("geometry mismatch");
      t.copyAstrometricSolution(ref);
      t.saveAs(out + "/" + name + s[1] + ".xisf", false, false, false, false);
      social("FIN", out + "/" + name + s[1] + "_2048.png", true);
      CONFIG.crops.forEach(function (c) {
         var p = t.celestialToImage(new Point(c[1], c[2]));
         if (p) cropPNG("FIN", p.x, p.y, c[3], c[4], out + "/" + name + s[1] + "_crop_" + c[0] + ".png", true);
      });
      t.forceClose();
   });
   ref.forceClose();
   log("finish: " + out);
}

// ============================================================ release
function annotate(w, out) {
   var HDR = "id,alpha,delta,magnitude,diameter\n", cat = out + "_catalogs"; ensureDir(cat);
   var c = HDR + CONFIG.release.circles.map(function (x) { return x[0] + "," + x[1].toFixed(6) + "," + x[2].toFixed(6) + ",," + x[3]; }).join("\n") + "\n";
   File.writeTextFile(cat + "/circles.csv", c);
   var l = HDR + CONFIG.release.labels.map(function (x) {
      var p = w.celestialToImage(new Point(x[1], x[2])), q = w.imageToCelestial(new Point(p.x + x[3], p.y + x[4]));
      return x[0] + "," + q.x.toFixed(6) + "," + q.y.toFixed(6) + ",,";
   }).join("\n") + "\n";
   File.writeTextFile(cat + "/labels.csv", l);
   var style = function (layer, size, lw, markers, labels) {
      layer.visible = true; layer.gprops.lineColor = 0xf0ffffff; layer.gprops.lineWidth = lw;
      layer.gprops.labelColor = 0xffffffff; layer.gprops.labelSize = size; layer.gprops.showMarkers = markers; layer.gprops.showLabels = labels;
   };
   // full view: grid + named stars + circles + labels; grid-free render for the labelled crops
   [[true, 64, 4, out + "_annotated_full.xisf"], [false, 54, 3, out + "_annotated_crops.xisf"]].forEach(function (r) {
      var before = ImageWindow.windows, engine = new AnnotationEngine;
      engine.Init(w); engine.layers = [];
      if (r[0]) {
         var g = new GridLayer; g.visible = true; g.gprops.lineColor = 0x50ffffff; g.gprops.lineWidth = 2;
         g.gprops.labelColor = 0xd0ffffff; g.gprops.labelSize = 34; engine.layers.push(g);
         var ns = new CatalogLayer(new NamedStarsCatalog); style(ns, r[1] * 0.7, r[2], true, true); engine.layers.push(ns);
      }
      var ci = new CatalogLayer(new CustomCatalog(cat + "/circles.csv")); style(ci, r[1], r[2], true, false); engine.layers.push(ci);
      var lb = new CatalogLayer(new CustomCatalog(cat + "/labels.csv")); style(lb, r[1], r[2], false, true);
      lb.gprops.labelFields = [null, null, null, null, "Name", null, null, null]; engine.layers.push(lb);
      engine.outputMode = AnnotationEngine.OutputMode.Image; engine.applySTF = false; engine.textScale = 1.0; engine.graphicsScale = 1.0;
      engine.removeDuplicates = true; engine.optimizeLabelPlacement = false;
      engine.dropShadow = true; engine.shadowOffset = 5; engine.verticalShadow = true;
      engine.Render();
      var nw = newWindows(before);
      if (!nw.length) throw new Error("AnnotateImage made no render");
      nw[0].saveAs(r[3], false, false, false, false); nw[0].forceClose();
      log("   saved " + r[3]);
   });
}
function stageRelease() {
   var R = CONFIG.release, rel = CONFIG.paths.releaseDir + "/" + R.name, N = rel + "/" + R.name; ensureDir(rel);
   var ref = ImageWindow.open(PROC + "/linear/RGB_linear_spcc.xisf")[0];
   [["_starless", "_starless"], ["", "_full"]].forEach(function (s) {
      var t = ImageWindow.open(PROC + "/colour/" + colourName() + s[0] + ".xisf")[0]; t.mainView.id = "REL";
      t.copyAstrometricSolution(ref);
      t.saveAs(N + s[1] + ".xisf", false, false, false, false); log("   saved " + N + s[1] + ".xisf");
      t.forceClose();
   });
   ref.forceClose();
   var w = ImageWindow.open(N + "_full.xisf")[0]; w.mainView.id = "REL_BUBBLE";
   annotate(w, rel + "/work");
   var crops = CONFIG.crops.map(function (c) { var p = w.celestialToImage(new Point(c[1], c[2])); return [c[0], p.x, p.y, c[3], c[4]]; });
   social("REL_BUBBLE", N + "_social_2048.png");
   openAs(rel + "/work_annotated_full.xisf", "ANN"); savePNG("ANN", N + "_annotated.png"); close("ANN");
   openAs(rel + "/work_annotated_crops.xisf", "ANNC");
   crops.forEach(function (c) {
      cropPNG("REL_BUBBLE", c[1], c[2], c[3], c[4], N + "_" + c[0] + "_crop.png");
      cropPNG("ANNC", c[1], c[2], c[3], c[4], N + "_" + c[0] + "_crop_labeled.png");
   });
   close("ANNC"); w.forceClose();
   openAs(N + "_starless.xisf", "SL");
   social("SL", N + "_starless_social_2048.png");
   crops.forEach(function (c) { cropPNG("SL", c[1], c[2], c[3], c[4], N + "_starless_" + c[0] + "_crop.png"); });
   close("SL");
   log("release: " + rel);
}

// ============================================================ run
var STAGES = { calibrate: stageCalibrate, blink: stageBlink, file: stageFile, stack: stageStack, crop: stageCrop,
               process: stageProcess, colour: stageColour, finish: stageFinish, release: stageRelease };
(function () {
   var run = (typeof jsArguments != "undefined" && jsArguments.length) ? jsArguments : CONFIG.run;
   log("=== bubble_pipeline: " + run.join(", ") + " ===");
   for (var i = 0; i < run.length; ++i) {
      if (!STAGES[run[i]]) { log("unknown stage " + run[i]); break; }
      var t0 = Date.now();
      try {
         log("--- " + run[i]);
         if (run[i] != "process") closeAll();
         STAGES[run[i]]();
         log("--- " + run[i] + " done in " + ((Date.now() - t0) / 1000).toFixed(0) + " s");
      } catch (e) { log("ERROR in " + run[i] + ": " + e + "\n" + (e.stack || "")); break; }
   }
   closeAll();
   log("=== end ===");
})();
