// Run only pure image, text and label checks, never the native CLI. All
// inputs come from synthetic fixtures. No desktop or AX queries run here.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const driver = String.raw`
let args = CommandLine.arguments
if args.count == 2 {
 // This form has no modal. Attached sheets and owned AX defaults are
 // exercised with the host's synthetic accessibility graph.
 let button=CommitControl(role:kAXButtonRole,caption:args[1],enabled:true)
 print(button?.kind.rawValue ?? "NO_REVIEW")
} else if args.count == 3 && args[1] == "text" {
 print(textChunks(args[2]) == nil ? "INVALID_TEXT" : "VALID_TEXT")
} else if args.count == 4 && args[1] == "enter" {
 let primary=CommitControl(role:kAXButtonRole,caption:args[3],enabled:true)
 print(keyReview("enter",role:args[2],primary:primary)?.rawValue ?? "NO_REVIEW")
} else {
 guard args.count == 5, let x=Double(args[3]), let y=Double(args[4]) else {fail("BAD_INPUT")}
 func load(_ path:String)->CGImage {
  let source=CGImageSourceCreateWithURL(URL(fileURLWithPath:path) as CFURL,nil)!
  return CGImageSourceCreateImageAtIndex(source,0,nil)!
 }
 let original=load(args[1]), updated=load(args[2])
 let (frame,_) = windowEvidence(original,view:"overview",geometry:"test",previous:nil,region:nil)
 let proof=frame["signature"] as! [String:Any]
 let (diff,_) = windowEvidence(updated,view:"changes",geometry:"test",previous:proof,region:nil)
 let bounds=CGRect(x:0,y:0,width:original.width,height:original.height)
 let same=pointerStillMatches(updated,proof:proof,local:CGPoint(x:x,y:y),bounds:bounds)
 let result=["changed":diff["changed"] as! Bool, "same":same]
 print(String(decoding:try! JSONSerialization.data(withJSONObject:result),as:UTF8.self))
}
`;

// Keep a single compilation per suite. No executable or frame survives close.
export function formReview(directory) {
  const source = fileURLToPath(
    new URL("../../../plugin-host/resources/native-control/", import.meta.url),
  );
  const main = readFileSync(join(source, "main.swift"), "utf8");
  const parts = main.split(
    "// let raw=FileHandle.standardInput.readDataToEndOfFile()",
  );
  assert.equal(parts.length, 2);
  const dir = directory ?? mkdtempSync(join(tmpdir(), "momo-form-proof-"));
  const close = () => {
    if (!directory) rmSync(dir, { recursive: true, force: true });
  };
  try {
    const binary = join(dir, "review");
    const input = join(dir, "main.swift");
    writeFileSync(input, parts[0] + driver);
    const developer = execFileSync("xcode-select", ["-p"], {
      encoding: "utf8",
    }).trim();
    const sdk = process.env.SDKROOT || join(developer, "SDKs", "MacOSX.sdk");
    execFileSync(
      "swiftc",
      [
        ...(existsSync(sdk) ? ["-sdk", sdk] : []),
        input,
        join(source, "ActionReview.swift"),
        join(source, "DesktopInput.swift"),
        join(source, "WindowControls.swift"),
        "-o",
        binary,
      ],
      { cwd: dir, timeout: 90000 },
    );
    const run = (...args) =>
      execFileSync(binary, args, {
        cwd: dir,
        timeout: 10000,
        encoding: "utf8",
      }).trim();
    return {
      review: run,
      compare(before, after, point) {
        const a = join(dir, "first.png"),
          b = join(dir, "second.png");
        writeFileSync(a, before);
        writeFileSync(b, after);
        return JSON.parse(run(a, b, String(point.x), String(point.y)));
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
