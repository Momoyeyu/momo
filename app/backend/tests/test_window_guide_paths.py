"""A directional window mark is one scoped gesture, never a list of inputs."""
import itertools

import pytest

from app.services import computer_tools, window_input
from test_local_computer_attention import local, window, _window_call, _window_turn
from test_window_guides import guided, SHOWN


def points(*pairs):
    return [{'x':x, 'y':y} for x,y in pairs]


PATH = points((26,28),(126,28),(126,142),(306,142))


def test_explain_order_only_after_confirmed_paint_and_never_send_input():
    for receipt in [SHOWN, {}, {'indicated':True,'executed':True}, {'ok':False,'code':'REVOKED'}]:
        guard=window_input.TurnGuard()
        guard.record('computer_action',{'action':'guide','shape':'path','points':PATH},receipt)
        assert ('from the ring to the arrow' in guard.finish) == (receipt == SHOWN)
        assert not guard.allows('computer_action') and not guard.allows('computer_request')


def properties():
    return next((r['function']['parameters']['properties'] for r in computer_tools.declarations()
                 if r['function']['name']=='computer_action'),{})


def test_path_negotiation_does_not_change_legacy_guides(window,local,monkeypatch):
    runtime,native,*_=local
    original=runtime.host.request
    def request(method,params=None):
        reply=original(method,params)
        if method=='native.start':
            return {**reply,'observationProtocol':1,'guideProtocol':base,'guidePathProtocol':path}
        return reply
    monkeypatch.setattr(runtime.host,'request',request)

    for base,path,interact in itertools.product((0,1),(0,1,2,True,'1',None),(False,True)):
        native.stop()
        native.start(1,12,['observe','interact'] if interact else ['observe'],None,None)
        enabled=bool(interact and base==1 and type(path) is int and path==1)
        props=properties()
        assert native.can_guide_path is enabled
        assert ('points' in props) is enabled
        assert ('path' in props.get('shape',{}).get('enum',[])) is enabled
        if base and interact and not enabled:
            assert props['shape']['enum']==['circle','arrow','box']
        if enabled:
            assert props['points']['minItems']==2 and props['points']['maxItems']==6
            assert props['points']['items']['additionalProperties'] is False
        native.text_only=True
        assert 'points' not in properties()
        native.text_only=False
    native.stop()
    assert not native.can_guide_path


def test_path_is_projected_once_from_2x_crop_and_cannot_turn_into_a_click(guided,monkeypatch):
    guided.native.can_guide_path=True
    def script(results):
        if not results:
            return [_window_call('wide',view='overview')]
        if 'detail' not in results:
            return [_window_call('detail',view='region',version=results['wide']['version'],
                                 x=20,y=10,width=120,height=82)]
        if 'mark' not in results:
            version=results['detail']['version']
            return [_window_call('mark','computer_action',version=version,action='guide',shape='path',points=PATH),
                    _window_call('click','computer_action',version=version,action='click',x=306,y=142)]
    requests=_window_turn(monkeypatch,script)
    assert requests[2][1]==[(480,328)]
    results,images=requests[-1]
    assert not images and results['mark']==SHOWN
    assert results['click']['code']=='TOOL_UNAVAILABLE'
    assert guided.calls[2:]==[{'action':'guide','shape':'path',
                              'points':points((53,34),(103,34),(103,91),(193,91))}]
    assert 'points' not in guided.native.last_input.summary()


def test_refuse_mixed_fields_and_stale_images_without_fallback(guided):
    wide=guided.read(view='overview')['version']
    path={'action':'guide','shape':'path','points':points((20,20),(90,20),(90,70))}
    guided.project()
    assert guided.act(wide,**path)['code']=='INVALID_OBSERVATION'
    guided.native.can_guide_path=True
    for invalid in [[],None,{},[{'x':20,'y':20}],points(*[(10*i+10,30) for i in range(7)]),
                    [[0,1],[0,2]], [{'x':20,'y':20},{'x':45,'y':20,'text':'hidden'}],
                    *[points((30,40),(bad,110)) for bad in [True,'12',None,float('nan'),float('inf'),-2,512]]]:
        assert guided.act(wide,**{**path,'points':invalid})['ok'] is False
    for field in ['text','after','key','controlToken','x','y','width','height','path','duration','guideClip']:
        assert guided.act(wide,**path,**{field:'untrusted'})['code']=='INVALID_OBSERVATION'
    for shape in ['circle','arrow','box','freehand',None]:
        assert guided.act(wide,**{**path,'shape':shape})['ok'] is False
    assert guided.act(wide,action='guide',points=path['points'])['ok'] is False
    assert len(guided.calls)==1
    status=guided.read(view='status')
    guided.native.publish_status(status['version'])
    for version in [wide,status['version']]:
        assert guided.act(version,**path)['code']=='STALE_OBSERVATION'
    assert len(guided.calls)==2


def test_geometry_limits_include_the_outline_and_both_markers(guided):
    guided.native.can_guide_path=True
    wide=guided.read(view='overview')['version']
    guided.project()
    for invalid in [
        points((10,10),(10,10)),points((50,50),(58.9,50)),
        points((25,25),(176,25)),points((25,25),(130,135)),
        points((10,10),(150,10),(150,40),(10,40)),
    ]:
        assert guided.act(wide,action='guide',shape='path',points=invalid)['code']=='INVALID_COORDINATE'
    guided.delta={'x':576,'y':64,'width':256,'height':256}
    detail=guided.read(view='changes',version=wide)['version']
    assert guided.project()==(256,256)
    def mark(x,y):
        return guided.act(detail,action='guide',shape='path',points=points((50,50),(x,y),(180,180)))
    for xy in [(19,50),(50,19),(237,50),(50,237)]:
        assert mark(*xy)['code']=='INVALID_COORDINATE'
    assert len(guided.calls)==2
    assert mark(20,180)==SHOWN
    assert guided.calls[-1]['points']==points((313,57),(298,122),(378,122))
    assert mark(20,180)['code']=='STALE_OBSERVATION'
