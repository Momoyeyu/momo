/** All artwork is keyed to the mascot, never to a profile or message. */
export const signature = Array.from('momo', c=>c.charCodeAt(0).toString(2).padStart(8,'0')).join('')
export const signalDuration = 4800
export const tau = Math.PI * 2
export const interpolate = (a:number,b:number,t:number)=>a+(b-a)*t

export function envelope(value:number,start:number,end:number) {
  const f = Math.min(1,Math.max(0,(value-start)/(end-start)))
  return f*f*(3-2*f)
}

// Before they settle on the crease, the two inks take separate arcs.
export function transit(angle:number, inclination:number, tilt:number) {
  const x=Math.cos(angle), y=Math.sin(angle)*inclination
  return {x:x*Math.cos(tilt)-y*Math.sin(tilt), y:x*Math.sin(tilt)+y*Math.cos(tilt), z:Math.sin(angle)}
}

// The analytic heart slows near both cusps. Place one bit per equal
// length of stroke instead, otherwise the zeroes pile up at the point.
export function heart(a:number) {
  return {
    x:Math.sin(a)**3,
    y:-(13*Math.cos(a)-5*Math.cos(2*a)-2*Math.cos(3*a)-Math.cos(4*a))/16-.12,
  };
}
function measureHeart(){
  const points=Array.from({length:513},(_,i)=>heart(tau*i/512));
  const lengths=[0];
  for(let i=1;i<points.length;i++){
    const p=points[i],q=points[i-1];
    lengths.push(lengths[i-1]+Math.hypot(p.x-q.x,p.y-q.y));
  }
  const total=lengths[lengths.length-1];
  return Array.from(signature,(_,i)=>{
    if (i===0) return points[0];
    const target=total*i/signature.length;
    const end=lengths.findIndex(length=>length>=target);
    const t=(target-lengths[end-1])/(lengths[end]-lengths[end-1]);
    return heart(tau*(end-1+t)/(points.length-1));
  });
}
const heartBits = measureHeart();

export function signalPoint(i:number, progress:number) {
  const bit=signature[i] === '1';
  const t=i/signature.length;
  const local=envelope(progress,.07+.17*t,.39+.08*t);
  const collapse=envelope(progress,.71+.1*t,.94+.05*t);
  const angle=t*tau;
  const spread=1-collapse;
  const orbit=transit((bit?1:-1)*(angle+tau*progress),.47,bit ? .32 : -.32);
  return {
    x:interpolate(orbit.x*.95,heartBits[i].x*.84,local)*spread,
    y:interpolate(orbit.y*.95,heartBits[i].y*.84,local)*spread,
    light:envelope(progress,0,.1)*(1-envelope(progress,.84,1)),
    bit, transform:local, collapse
  };
}
