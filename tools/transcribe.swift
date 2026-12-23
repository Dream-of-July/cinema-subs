// 用 macOS 离线语音识别把 wav 转成带时间的分段 JSON，仅用于测试自动对时。用法：transcribe 输入.wav 输出.json 起始秒 时长秒
import Foundation
import Speech
import AVFoundation

let a = CommandLine.arguments
let startS = Double(a[3])!, durS = Double(a[4])!
let locale = Locale(identifier: "en-US")
let t = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange])
let installed = await SpeechTranscriber.installedLocales.map { $0.identifier(.bcp47) }
guard installed.contains("en-US") else { print("NOT_INSTALLED", installed); exit(3) }
let src = try AVAudioFile(forReading: URL(fileURLWithPath: a[1]))
let sr = src.processingFormat.sampleRate
src.framePosition = AVAudioFramePosition(startS * sr)
let tmp = URL(fileURLWithPath: a[2] + ".tmp.wav")
do {
  let out = try AVAudioFile(forWriting: tmp, settings: src.fileFormat.settings)
  var left = AVAudioFrameCount(durS * sr)
  while left > 0 {
    let buf = AVAudioPCMBuffer(pcmFormat: src.processingFormat, frameCapacity: min(left, 160000))!
    try src.read(into: buf, frameCount: min(left, 160000)); if buf.frameLength == 0 { break }
    try out.write(from: buf); left -= buf.frameLength
  }
}
let analyzer = SpeechAnalyzer(modules: [t])
let reader = Task { () -> [[String: Any]] in
  var r = [[String: Any]]()
  for try await x in t.results where x.isFinal {
    r.append(["start": startS + x.range.start.seconds, "end": startS + x.range.end.seconds, "text": String(x.text.characters)])
  }
  return r
}
if let last = try await analyzer.analyzeSequence(from: AVAudioFile(forReading: tmp)) { try await analyzer.finalizeAndFinish(through: last) } else { await analyzer.cancelAndFinishNow() }
let segs = try await reader.value
try JSONSerialization.data(withJSONObject: segs, options: [.prettyPrinted]).write(to: URL(fileURLWithPath: a[2]))
try? FileManager.default.removeItem(at: tmp)
print("段数", segs.count)
