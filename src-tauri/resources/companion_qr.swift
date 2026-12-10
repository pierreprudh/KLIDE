import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation

guard let url = readLine(), !url.isEmpty else { exit(1) }
let qr = CIFilter.qrCodeGenerator()
qr.message = Data(url.utf8)
qr.correctionLevel = "M"

guard let image = qr.outputImage,
      let bitmap = CIContext(options: [.useSoftwareRenderer: true])
          .createCGImage(image, from: image.extent) else { exit(1) }
let width = bitmap.width
var pixels = [UInt8](repeating: 255, count: width * width)
pixels.withUnsafeMutableBytes { raw in
    guard let graphics = CGContext(data: raw.baseAddress, width: width, height: width,
                                   bitsPerComponent: 8, bytesPerRow: width,
                                   space: CGColorSpaceCreateDeviceGray(),
                                   bitmapInfo: CGImageAlphaInfo.none.rawValue) else { exit(1) }
    graphics.interpolationQuality = .none
    graphics.draw(bitmap, in: CGRect(x: 0, y: 0, width: width, height: width))
}

func isDark(_ x: Int, _ y: Int) -> Bool {
    guard x >= 0, x < width, y >= 0, y < width else { return false }
    return pixels[y * width + x] < 128
}

// `--matrix`: one line of 0/1 per module row, for the app to draw.
if CommandLine.arguments.contains("--matrix") {
    for y in 0 ..< width {
        print((0 ..< width).map { isDark($0, y) ? "1" : "0" }.joined())
    }
    exit(0)
}

// Each module takes one column. Two module rows share one terminal row.
let white = "\u{001B}[97;107m"
let black = "\u{001B}[30;40m"
let top = "\u{001B}[30;107m"
let bottom = "\u{001B}[97;40m"
let reset = "\u{001B}[0m"
func dark(_ x: Int, _ y: Int) -> Bool { isDark(x, y) }
for y in stride(from: -4, to: width + 4, by: 2) {
    var row = ""
    for x in -4 ..< width + 4 {
        switch (dark(x, y), dark(x, y + 1)) {
        case (true, true): row += black + " "
        case (true, false): row += top + "▀"
        case (false, true): row += bottom + "▀"
        case (false, false): row += white + " "
        }
    }
    print(row + reset)
}
