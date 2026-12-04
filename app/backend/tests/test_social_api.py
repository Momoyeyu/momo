from fastapi.testclient import TestClient

from app.main import app
import pytest


@pytest.mark.parametrize("field,value", [("endpoint", "ws://127.0.0.1:3001"), ("token", "unused-old-secret")])
def test_native_qq_api_rejects_removed_bridge_fields(field, value):
    response = TestClient(app).put('/api/social/accounts/qq', json={field: value})
    assert response.status_code == 422


def test_native_qq_api_rejects_external_transport():
    response = TestClient(app).post('/api/social/accounts/qq/connect', json={"transport": "external"})
    assert response.status_code == 422


def test_account_api_is_separate_from_general_configuration_and_exposes_native_only_settings():
    client = TestClient(app)
    assert [row['provider'] for row in client.get('/api/social/accounts').json()['accounts']] == ['qq']
    body = {'enabled': False, 'accountId': 'qq-main', 'expectedSelfId': '12345'}
    response = client.put('/api/social/accounts/qq', json=body)
    assert response.status_code == 200
    assert response.json()['transport'] == 'managed'
    assert not {'endpoint', 'token', 'hasCredential'}.intersection(response.json())
    assert 'qq-main' not in client.get('/api/state').text
    assert client.put('/api/social/accounts/qq', json={'ownerPeerId': '999'}).status_code == 422
    assert client.put('/api/social/accounts/qq', json={'permissions': {'proactive': True}}).status_code == 200


def test_account_api_cannot_reconcile_another_accounts_command():
    response = TestClient(app).post('/api/social/accounts/qq/reconcile', json={
        'commandId': 'not-owned', 'outcome': 'closed_unknown'})
    assert response.status_code == 400


def test_account_api_uses_normal_local_capability_authentication(monkeypatch):
    monkeypatch.setenv('MOMO_DESKTOP_TOKEN', 'local-private-capability')
    client = TestClient(app)
    response = client.get('/api/social/accounts')
    assert response.status_code == 403
    assert client.get('/api/social/accounts', headers={'x-momo-token': 'local-private-capability'}).status_code == 200


def test_retired_provider_routes_reject_before_account_access():
    client = TestClient(app)
    for method, path, body in [
        ("put", "/wechat", {"enabled": True}),
        ("post", "/wechat/connect", None),
        ("post", "/wechat/disconnect", None),
        ("post", "/wechat/resume", None),
        ("put", "/wechat/owner", {"peerId": "23456", "accountId": "qq-main", "expectedSelfId": "", "policyRevision": 0}),
        ("get", "/wechat/records", None),
        ("post", "/wechat/reconcile", {"commandId": "old-command", "outcome": "closed_unknown"}),
    ]:
        response = getattr(client, method)("/api/social/accounts" + path, **({"json": body} if body is not None else {}))
        assert response.status_code == 422


@pytest.mark.parametrize('peer', ['abc', '1234', '012345', '１２３４５', '1234567890123', '12345,23456', ' 12345 '])
def test_qq_allowlist_api_rejects_malformed_numbers_atomically(peer):
    client = TestClient(app)
    before = client.get('/api/social/accounts').json()['accounts'][0]['allowlist']
    response = client.put('/api/social/accounts/qq', json={'allowlist': [{'peerId': '12345'}, {'peerId': peer}]})
    assert response.status_code == 422
    assert client.get('/api/social/accounts').json()['accounts'][0]['allowlist'] == before

def test_owner_route_requires_local_auth_and_valid_current_identity(monkeypatch):
    monkeypatch.setenv('MOMO_DESKTOP_TOKEN', 'local-private-capability')
    client = TestClient(app)
    headers = {'x-momo-token': 'local-private-capability'}
    path = '/api/social/accounts/qq/owner'
    client.put('/api/social/accounts/qq', headers=headers, json={'expectedSelfId':'10001'}).raise_for_status()
    snapshot = client.get('/api/social/accounts', headers=headers).json()['accounts'][0]
    body = {key: snapshot[key] for key in ('accountId','expectedSelfId','policyRevision')}
    assert client.put(path, json={**body, 'peerId':'20002'}).status_code == 403
    for value in ('10001', 'abc', '', '１２３４５', '00001', '1234', '1234567890123'):
        assert client.put(path, headers=headers, json={**body,'peerId':value}).status_code == 422
    for stale in ({'accountId':'other'}, {'expectedSelfId':'30003'}, {'policyRevision':0}):
        assert client.put(path, headers=headers, json={**body, **stale, 'peerId':'20002'}).status_code == 409
    assert client.get('/api/social/accounts', headers=headers).json()['accounts'][0]['ownerPeerId'] is None
    assert client.post('/api/social/accounts/qq/owner-challenge', headers=headers, json={'peerId':'20002'}).status_code == 404
