// 把蓝光图形字幕（.sup）在本机识别成 SRT。用法：pgs-ocr 输入.sup 输出.srt [en-US]
import Foundation
import Vision
import CoreGraphics

let args = CommandLine.arguments
guard args.count >= 3, let data = FileManager.default.contents(atPath: args[1]) else { print("用法：pgs-ocr 输入.sup 输出.srt [语言]"); exit(2) }
let lang = args.count > 3 ? args[3] : "en-US"
let b = [UInt8](data)
func u16(_ i: Int) -> Int { Int(b[i]) << 8 | Int(b[i + 1]) }
func u24(_ i: Int) -> Int { Int(b[i]) << 16 | u16(i + 1) }
func u32(_ i: Int) -> Int { u16(i) << 16 | u16(i + 2) }

struct Obj { var w = 0, h = 0; var rle: [UInt8] = [] }
struct Shown { var start: Int; var end: Int; var images: [CGImage] }
var palette = [Int: (UInt8, UInt8)]()          // 索引 -> (亮度, 不透明度)
var objects = [Int: Obj](), placed = [(id: Int, y: Int)]()
var shown = [Shown](), open: Shown?

func decode(_ o: Obj) -> CGImage? {
  guard o.w > 0, o.h > 0 else { return nil }
  let pad = 24, W = o.w + pad * 2, H = o.h + pad * 2
  var px = [UInt8](repeating: 0, count: W * H)
  var i = 0, x = 0, y = 0
  let r = o.rle
  func put(_ c: Int, _ n: Int) {
    if let p = palette[c], y < o.h { let v = UInt8(Int(p.0) * Int(p.1) / 255); for k in x..<min(x + n, o.w) { px[(y + pad) * W + k + pad] = v } }
    x += n
  }
  while i < r.count {
    let c = Int(r[i]); i += 1
    if c != 0 { put(c, 1); continue }
    guard i < r.count else { break }
    let f = Int(r[i]); i += 1
    if f == 0 { x = 0; y += 1; continue }
    var n = f & 0x3f
    if f & 0x40 != 0 { guard i < r.count else { break }; n = n << 8 | Int(r[i]); i += 1 }
    var color = 0
    if f & 0x80 != 0 { guard i < r.count else { break }; color = Int(r[i]); i += 1 }
    put(color, n)
  }
  guard let provider = CGDataProvider(data: Data(px) as CFData) else { return nil }
  return CGImage(width: W, height: H, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: W, space: CGColorSpaceCreateDeviceGray(),
                 bitmapInfo: [], provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
}

var p = 0, pts = 0
while p + 13 <= b.count, b[p] == 0x50, b[p + 1] == 0x47 {
  let t = u32(p + 2) / 90, type = b[p + 10], size = u16(p + 11), s = p + 13
  guard s + size <= b.count else { break }
  switch type {
  case 0x16:
    pts = t
    if b[s + 7] & 0xC0 != 0 { objects.removeAll(); }
    placed.removeAll()
    var q = s + 11
    for _ in 0..<Int(b[s + 10]) { placed.append((u16(q), u16(q + 6))); q += b[q + 3] & 0x80 != 0 ? 16 : 8 }
  case 0x14:
    var q = s + 2
    while q + 5 <= s + size { palette[Int(b[q])] = (b[q + 1], b[q + 4]); q += 5 }
  case 0x15:
    let id = u16(s)
    if b[s + 3] & 0x80 != 0 { objects[id] = Obj(w: u16(s + 7), h: u16(s + 9), rle: Array(b[(s + 11)..<(s + size)])) }
    else { objects[id]?.rle += b[(s + 4)..<(s + size)] }
  case 0x80:
    if var o = open { o.end = pts; shown.append(o); open = nil }
    let imgs = placed.sorted { $0.y < $1.y }.compactMap { objects[$0.id].flatMap(decode) }
    if !imgs.isEmpty { open = Shown(start: pts, end: pts + 4000, images: imgs) }
  default: break
  }
  p = s + size
}
if let o = open { shown.append(o) }
FileHandle.standardError.write("图形字幕 \(shown.count) 条\n".data(using: .utf8)!)

func read(_ img: CGImage) -> String {
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate; req.recognitionLanguages = [lang]; req.usesLanguageCorrection = true
  try? VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
  let lines = (req.results ?? []).sorted { abs($0.boundingBox.midY - $1.boundingBox.midY) > 0.12 ? $0.boundingBox.midY > $1.boundingBox.midY : $0.boundingBox.minX < $1.boundingBox.minX }
  return lines.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}
func stamp(_ ms: Int) -> String { String(format: "%02d:%02d:%02d,%03d", ms / 3600000, ms / 60000 % 60, ms / 1000 % 60, ms % 1000) }
var texts = [String](repeating: "", count: shown.count)
let lock = NSLock()
DispatchQueue.concurrentPerform(iterations: shown.count) { k in
  let t = autoreleasepool { shown[k].images.map(read).joined(separator: "\n") }
  lock.lock(); texts[k] = t; lock.unlock()
}
var out = "", n = 0, empty = 0
for (k, s) in shown.enumerated() {
  if texts[k].isEmpty { empty += 1; continue }
  n += 1; out += "\(n)\n\(stamp(s.start)) --> \(stamp(s.end))\n\(texts[k])\n\n"
}
try! out.write(toFile: args[2], atomically: true, encoding: .utf8)
print("识别 \(n) 条，空白 \(empty) 条")
