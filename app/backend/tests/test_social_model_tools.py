import json
import pytest
from app.services import checkpoint
from app.services.social import social
from conftest import configured_native_social

pytestmark = pytest.mark.usefixtures("enabled_qq_mod")


def test_only_granted_qq_tools_are_projected_and_remote_cannot_get_admin(monkeypatch):
    from app.services import social_tools
    assert social_tools.declarations(source='meeting') == []
    configured_native_social(social, permissions={'contacts': True, 'history': True, 'proactive': True, 'media': True, 'groups': True, 'friendRequests': True, 'groupManagement': True})
    def tools(source):
        return {row['function']['name']: row['function'] for row in social_tools.declarations(source=source)}
    assert set(tools('meeting')) == {'qq_read', 'qq_send', 'qq_manage'}
    remote = tools('qq')
    assert set(remote) == {'qq_read', 'qq_send', 'qq_manage'}
    assert [op['properties']['operation']['const'] for op in remote['qq_manage']['parameters']['oneOf']] == ['collect_sticker']
    operations = lambda source: {schema['properties']['operation']['const']
                                 for schema in tools(source)['qq_read']['parameters']['oneOf']}
    assert {'friends', 'friend', 'history', 'group_members', 'favorite_stickers'} <= operations('meeting')
    assert 'friend' not in operations('qq')
    social.put('qq', {'permissions': {'groups': False}})
    assert 'group_members' not in operations('meeting')
    assert 'history' in operations('meeting')


def test_social_tool_uses_the_coordinator_not_direct_host(monkeypatch):
    from app.services import social_tools
    calls=[]
    monkeypatch.setattr(social_tools.runtime, 'social_action', lambda action,args: calls.append((action,args)) or {'ok':True})
    assert json.loads(social_tools.execute('qq_contacts',{'limit':12}))['ok'] is True
    assert calls==[('contacts.list',{'limit':12})]
    assert social_tools.execute('qq_unknown',{}) is None
