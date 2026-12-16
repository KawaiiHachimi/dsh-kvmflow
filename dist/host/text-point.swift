import Foundation
import Vision

// Read one frame on stdin. Only the location of an exact, unique label leaves this process.
let input = FileHandle.standardInput.readDataToEndOfFile()
guard let split = input.firstIndex(of: 10), let wanted = String(data: input[..<split], encoding: .utf8) else { exit(1) }
let frame = Data(input.dropFirst(split + 1))
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "en-US"]
request.usesLanguageCorrection = false
try VNImageRequestHandler(data: frame).perform([request])
let matches = (request.results ?? []).filter {
    $0.topCandidates(1).first?.string.trimmingCharacters(in: .whitespacesAndNewlines) == wanted
}
if matches.count == 1 {
    let box = matches[0].boundingBox
    print(box.midX, 1 - box.midY)
}
