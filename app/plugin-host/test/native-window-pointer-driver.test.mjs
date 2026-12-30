import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

test('Swift pointer state machine pairs every button on interruption and cancels stale double clicks', {
  skip:process.platform!=='darwin',timeout:110000,
}, t=>{
  // A logical clock and an in-memory event sink only. No window, live input
  // sampling, authorization prompts or system event dispatch occurs.
  const home=mkdtempSync(join(tmpdir(),'momo-pointer-state-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'Probe.swift');
  const source=fileURLToPath(new URL('../resources/native-control/PointerInput.swift',import.meta.url));
  writeFileSync(file,String.raw`
import AppKit

@MainActor final class Synthetic: PointerDriver {
    var now: TimeInterval = 0
    var doubleClickInterval: TimeInterval = 0.3
    var checks = 0, checkedAt = [CGPoint](), hiddenAt: CGPoint?
    var refuse: Int?, error = "USER_TAKEOVER"
    var fresh = true, latency: TimeInterval = 0, captures = 0
    var messages = [String](), moves = [CGPoint](), releases = [CGPoint]()
    var held = false, drop: Int?, allowDown = true
    var guarded: CGPoint?, reason = "REVIEW_SEND"

    func failure(at point: CGPoint, activating: Bool) -> String? {
        checks += 1
        checkedAt.append(point)
        if activating && point == guarded { return reason }
        return checks == refuse ? error : nil
    }
    func visible(at point: CGPoint) -> Bool { point != hiddenAt }
    func pixelsStillMatch() async -> Bool {
        precondition(!held)
        captures += 1
        now += latency
        return fresh
    }
    func hover(at point: CGPoint) -> Bool {
        messages.append("hover")
        moves.append(point)
        return true
    }
    func down(at point: CGPoint, right: Bool, clicks: Int) -> Bool {
        precondition(!held)
        guard allowDown else { return false }
        held = true
        messages.append((right ? "right" : "left") + String(clicks))
        return true
    }
    func drag(to point: CGPoint) -> Bool {
        precondition(held)
        guard moves.count != drop else { return false }
        messages.append("drag")
        moves.append(point)
        return true
    }
    func release(at point: CGPoint) {
        precondition(held)
        held = false
        messages.append("up")
        releases.append(point)
    }
    func pause(_ seconds: TimeInterval) {
        precondition(seconds >= 0 && seconds < 0.1)
        now += seconds
    }
}

@main struct Probe {
    @MainActor static func main() async {
        let size = CGSize(width:1200,height:1200)
        func gesture(_ kind:String, _ fields:[String:Any] = [:]) -> PointerGesture? {
            var raw: [String:Any] = ["action":kind,"x":600,"y":600]
            if kind == "drag" { raw["toX"]=900; raw["toY"]=360 }
            raw.merge(fields) { _,new in new }
            return PointerGesture(raw,size:size)
        }
        for key in ["x","y","toX","toY"] {
            let invalid: [Any] = [-1,true,Double.infinity,Double.nan,"23",1200]
            for value in invalid { precondition(gesture("drag",[key:value]) == nil) }
        }
        for kind in ["guide","mouse_up","mouse_down","press","click","scroll","game",""] {
            precondition(gesture(kind) == nil)
        }
        for name in ["hover","right_click","double_click"] {
            precondition(gesture(name,["toX":5]) == nil)
        }
        for length in [0.0,3,5.99,6,17,80,177,480,480.01,500] {
            for (x,y) in [(1.0,0.0),(-1,0),(0,1),(0,-1)] {
                let g=gesture("drag",["toX":600+x*length,"toY":600+y*length])
                if !(6...480).contains(length) { precondition(g == nil); continue }
                let steps=g!.path
                precondition((5...20).contains(steps.count) && steps.last == g!.destination)
                var previous = 0.0
                for point in steps {
                    let distance=hypot(point.x-600,point.y-600)
                    precondition(distance > previous && distance <= length)
                    previous=distance
                }
            }
        }
        func execute(_ gesture:PointerGesture, _ driver:Synthetic, _ expected:String?) async {
            let result = await runPointer(gesture,driver)
            precondition(result == expected && !driver.held)
        }
        let hover = Synthetic()
        await execute(gesture("hover")!,hover,nil)
        precondition(hover.messages == ["hover"] && hover.releases.isEmpty)
        let right = Synthetic()
        await execute(gesture("right_click")!,right,nil)
        precondition(right.messages == ["right1","up"] && right.captures == 0)
        let twice = gesture("double_click")!
        let both = Synthetic()
        await execute(twice,both,nil)
        precondition(both.messages == ["left1","up","left2","up"] && both.captures == 1)
        for failure in ["FOCUS_CHANGED","USER_TAKEOVER","REVOKED","STALE_OBSERVATION"] {
            for check in 1...3 {
                let d = Synthetic()
                d.refuse=check;d.error=failure
                let partial = check>1 && !["FOCUS_CHANGED","USER_TAKEOVER"].contains(failure)
                await execute(twice,d,partial ? "POINTER_INTERRUPTED" : failure)
                precondition(d.messages == (check==1 ? [] : ["left1","up"]))
            }
        }
        for late in [false,true] {
            let d=Synthetic()
            d.fresh=late;d.latency=late ? 0.4 : 0
            await execute(twice,d,"POINTER_INTERRUPTED")
            precondition(d.messages == ["left1","up"])
        }
        let drag=gesture("drag")!
        // Revocation on the first move turns a drag into a down/up at its
        // origin. A guarded origin must never even receive the down.
        for speed: ActionSpeed in [.deliberate, .balanced, .fast] {
            for reason in ["REVIEW_SEND", "REVIEW_DELETE", "REVIEW_PAYMENT"] {
                for gesture in [drag, twice, gesture("right_click")!] {
                    let d = Synthetic()
                    d.guarded = gesture.start
                    d.reason = reason
                    d.refuse = 2
                    let result = await runPointer(gesture, d, speed: speed)
                    precondition(result == reason && d.messages.isEmpty && !d.held)
                }
                // If a control appears along an in-progress route, release
                // at the last safe point, never at the guarded point.
                for (index, point) in drag.path.enumerated() {
                    let d = Synthetic()
                    d.guarded = point
                    d.reason = reason
                    let result = await runPointer(drag, d, speed: speed)
                    precondition(result == "POINTER_INTERRUPTED" && !d.held)
                    precondition(d.moves.count == index && d.releases == [d.moves.last ?? drag.start])
                }
            }
        }
        precondition(ActionSpeed(setting:nil) == .balanced)
        precondition(ActionSpeed(setting:"deliberate") == .deliberate)
        precondition(ActionSpeed(setting:"fast") == .fast)
        precondition(ActionSpeed(setting:true) == nil && ActionSpeed(setting:"invalid") == nil)
        let window=CGRect(x:-1000,y:-140,width:1200,height:1200)
        let scope:[String:Any] = ["motionBounds":["x":20.0,"y":30.0,"width":780.0,"height":720.0]]
        let target=CGPoint(x:600,y:600)
        func cursor(_ global:CGPoint) -> CGPoint? {
            hoverOrigin(scope, cursor:global, window:window, target:target)
        }
        precondition(cursor(CGPoint(x:-600,y:360)) == CGPoint(x:400,y:500))
        precondition(cursor(CGPoint(x:-190,y:360)) == nil)
        precondition(cursor(CGPoint(x:-975,y:-100)) == nil)
        precondition(cursor(CGPoint(x:-399,y:461)) == nil)
        precondition(cursor(CGPoint(x:800,y:800)) == nil)
        var hoverTime=1.0,dragTime=1.0,clickTime=1.0
        var textDelay:UInt32=100000
        for speed in [ActionSpeed.deliberate, .balanced, .fast] {
            let move=Synthetic()
            let outcome = await runPointer(gesture("hover")!,move,speed:speed,hoverFrom:CGPoint(x:400,y:500))
            precondition(outcome == nil && move.moves.count>1 && move.moves.last==target)
            precondition(move.moves.allSatisfy { $0.x >= 400 && $0.x <= 600 && $0.y >= 500 && $0.y <= 600 })
            precondition(move.now > 0 && move.now < hoverTime)
            hoverTime=move.now
            for index in move.moves.indices {
                let d=Synthetic();d.refuse=index+2
                let interrupted=await runPointer(gesture("hover")!,d,speed:speed,hoverFrom:CGPoint(x:400,y:500))
                precondition(interrupted=="USER_TAKEOVER" && d.moves.count==index && d.releases.isEmpty)
            }
            let d=Synthetic()
            let result = await runPointer(drag,d,speed:speed)
            precondition(result==nil && d.now>0 && d.now<dragTime && d.releases==[drag.destination!])
            dragTime=d.now
            let c=Synthetic()
            let click = await runPointer(twice,c,speed:speed)
            precondition(click==nil && c.now>0 && c.now<clickTime && c.releases.count==2)
            clickTime=c.now
            precondition(speed.textDelay>0 && speed.textDelay<textDelay)
            textDelay=speed.textDelay
        }
        let ok=Synthetic()
        await execute(drag,ok,nil)
        precondition(ok.moves == drag.path && ok.releases == [drag.destination!])
        precondition(ok.now >= 0.089 && ok.now <= 0.221)
        let unable=Synthetic();unable.allowDown=false
        await execute(drag,unable,"EVENT_FAILED")
        precondition(unable.messages.isEmpty)
        for i in drag.path.indices {
            let occluded=Synthetic();occluded.hiddenAt=drag.path[i]
            await execute(drag,occluded,"TARGET_WINDOW_NOT_FOCUSED")
            precondition(occluded.messages.isEmpty)
            for fault in ["USER_TAKEOVER","REVOKED","FOCUS_CHANGED","EVENT_FAILED"] {
                let d=Synthetic()
                if fault == "EVENT_FAILED" {d.drop=i} else {d.refuse=i+2;d.error=fault}
                let expected = ["USER_TAKEOVER","FOCUS_CHANGED"].contains(fault) ? fault : "POINTER_INTERRUPTED"
                await execute(drag,d,expected)
                precondition(d.moves == Array(drag.path.prefix(i)))
                precondition(d.releases == [d.moves.last ?? drag.start])
                precondition(d.messages.first == "left1" && d.messages.last == "up")
            }
        }
        print("synthetic-gestures-ok")
    }
}
`);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const binary=join(home,'probe');
  const args=existsSync(sdk)?['-sdk',sdk]:[];
  execFileSync('swiftc',[...args,source,file,'-o',binary],{cwd:home,timeout:90000});
  assert.equal(execFileSync(binary,[],{encoding:'utf8',cwd:home,timeout:6000}).trim(),'synthetic-gestures-ok');
});
