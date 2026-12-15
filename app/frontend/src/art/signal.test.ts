import {it,expect} from 'vitest'
import {envelope,signalPoint,signature,transit} from './signal'
it('the motif is four real bytes and reverses deterministically',()=>{
  expect(signature).toBe('01101101011011110110110101101111')
  for(let i=0;i<32;i++){
    const p=signalPoint(i,.54)
    expect(p.light).toBe(1)
    expect(signalPoint(i,1).light).toBe(0)
    expect(Math.abs(signalPoint(i,1).x)+Math.abs(signalPoint(i,1).y)).toBe(0)
    expect(signalPoint(i,.54)).toEqual(p)
  }
})
it('the scene clamps outer beats and uses both sides of the ellipse',()=>{
  expect(envelope(1.4,0,1)).toBe(1)
  expect(envelope(-1,0,1)).toBe(0)
  expect(transit(Math.PI/2,.5,0).z).toBeGreaterThan(0)
  expect(transit(-Math.PI/2,.5,0).z).toBeLessThan(0)
})

it('separates adjacent bits around both cusps of the heart',()=>{
  const positions=Array.from(signature,(_,i)=>signalPoint(i,.5))
  for(const [i,point] of positions.entries()){
    const next=positions[(i+1)%positions.length]
    expect(Math.hypot(point.x-next.x,point.y-next.y)).toBeGreaterThan(.06)
  }
})