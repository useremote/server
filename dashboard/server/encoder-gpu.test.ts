// The owner's encoder GPU (engine README "Encoder GPU choice"): the probe lists the GPUs that encode, the device
// setting names one as "<rank>:<name>", and the settings line carries it as two extra fields only for an engine that
// listed it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readEncoderGpu, readEncoders, streamConfig, type EncoderReport } from "@remote/engine-client";
import { checkedSettings } from "./settings.ts";

const rtx = { name: "NVIDIA GeForce RTX 3060", number: 1, codecs: ["hevc", "h264"] as const };
const intel = { name: "Intel(R) UHD Graphics 770", number: 1, codecs: ["av1", "hevc", "h264"] as const };
const host: EncoderReport = { codecs: ["hevc", "h264"], hardware: true, yuv444: [], hdr: false,
  gpus: [{ ...rtx, codecs: [...rtx.codecs] }, { ...intel, codecs: [...intel.codecs] }] };
const all = { av1: "hardware", hevc: "hardware", h264: "hardware" } as const;
const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");

test("the probe's GPU list is read, and a malformed one drops only the list", () => {
  const base = { codecs: ["hevc", "h264"], hardware: true, yuv444: [], hdr: false };
  assert.deepEqual(readEncoders({ ...base, gpus: [rtx] })?.gpus, [{ ...rtx, codecs: ["hevc", "h264"] }]);
  for (const gpus of [[{ ...rtx, number: 0 }], [{ ...rtx, number: 17 }], [{ ...rtx, name: "" }], [{ ...rtx, name: "a\u0007" }],
    [{ ...rtx, name: "x".repeat(129) }], [{ ...rtx, codecs: [] }], [{ ...rtx, codecs: ["vp9"] }], "x", Array(9).fill(rtx)]) {
    const report = readEncoders({ ...base, gpus });
    assert.ok(report, "the codecs survive");
    assert.equal(report.gpus, undefined, JSON.stringify(gpus).slice(0, 60));
  }
});

test("the setting is Auto or a rank and a name the line can carry", () => {
  assert.deepEqual(readEncoderGpu("1:NVIDIA GeForce RTX 3060"), { number: 1, name: "NVIDIA GeForce RTX 3060" });
  assert.deepEqual(readEncoderGpu("16:A:B"), { number: 16, name: "A:B" });
  for (const bad of ["auto", "", "0:A", "17:A", "1:", "A", "1:a\nb", "1:" + "é".repeat(65), 1]) assert.equal(readEncoderGpu(bad), undefined, String(bad));
  assert.equal(checkedSettings("device", { encoder_gpu: "1:NVIDIA GeForce RTX 3060" }).encoder_gpu, "1:NVIDIA GeForce RTX 3060");
  assert.equal(checkedSettings("device", { encoder_gpu: "auto" }).encoder_gpu, "auto");
  assert.throws(() => checkedSettings("device", { encoder_gpu: "1:a\u0000b" }));
});

test("a listed GPU adds the two fields, and its codecs decide Auto", () => {
  const plain = streamConfig({}, { video_codec: "auto" }, {}, "full", { host, viewer: all });
  assert.equal(plain.config.split(" ").length, 25, "Auto keeps the 25-field line");
  const chosen = streamConfig({}, { video_codec: "auto", encoder_gpu: "1:Intel(R) UHD Graphics 770" }, {}, "full", { host, viewer: all });
  const fields = chosen.config.split(" ");
  assert.equal(fields.length, 27);
  assert.deepEqual(fields.slice(25), [hex(intel.name), "1"]);
  assert.equal(chosen.codec, "hevc", "Auto stays within what every display's GPU encodes and the chosen card has");
});

test("a GPU the engine doesn't list, or an engine that lists none, keeps the 25-field line", () => {
  for (const [encoder_gpu, report] of [["2:NVIDIA GeForce RTX 3060", host], ["1:Gone", host], ["1:NVIDIA GeForce RTX 3060", { ...host, gpus: undefined }]] as const) {
    const config = streamConfig({}, { encoder_gpu }, {}, "full", { host: report, viewer: all }).config.split(" ");
    assert.equal(config.length, 25, encoder_gpu);
  }
});
