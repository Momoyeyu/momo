import os
import pytest
from fastapi.testclient import TestClient
from app.main import app
from app.services import social_media
from app.services.social import social,SocialError
from conftest import configured_native_social


def test_user_media_is_private_bounded_and_account_and_audience_scoped():
    configured_native_social(social,permissions={'media':True})
    row=social_media.store('note.txt','text/plain',b'hello')
    assert social_media.payload(row['mediaId'])['dataBase64']=='aGVsbG8='
    assert social_media.listing()==[row]
    with pytest.raises(SocialError):social_media.payload(row['mediaId'],audience='another-contact')
    social.put('qq',{'enabled':False,'expectedSelfId':'12345'})
    assert social_media.listing()==[]
    with pytest.raises(SocialError):social_media.payload(row['mediaId'])


def test_media_rejects_paths_scripts_invalid_sizes_and_symlink_reads(tmp_path):
    configured_native_social(social,permissions={'media':True})
    for name,mime,data in [('../password','text/plain',b'x'),('foo.exe','application/octet-stream',b'x'),('empty.txt','text/plain',b''),('x.txt','text/plain',b'x'*(social_media.MAX_BYTES+1))]:
        with pytest.raises(SocialError):social_media.store(name,mime,data)
    row=social_media.store('note.txt','text/plain',b'hello')
    binary=social_media._root()/(row['mediaId']+'.bin');binary.unlink();binary.symlink_to(tmp_path/'secret')
    with pytest.raises(SocialError):social_media.payload(row['mediaId'])


def test_media_available_without_a_separate_permission_and_validates_before_commit():
    configured_native_social(social)
    client=TestClient(app)
    social.put('qq',{'permissions':{'media':False}})
    assert client.get('/api/social/accounts/qq/media').json()=={'items':[]}
    uploaded=client.post('/api/social/accounts/qq/media',files={'file':('note.txt',b'hello','text/plain')})
    assert uploaded.status_code==200
    item=uploaded.json()
    assert set(item)=={'mediaId','name','mime','size'}
    assert client.get('/api/social/accounts/qq/media').json()=={'items':[item]}
    assert client.delete('/api/social/accounts/qq/media/'+item['mediaId']).status_code==200
    assert client.get('/api/social/accounts/qq/media').json()=={'items':[]}


def test_local_uploads_and_fetched_files_stay_in_their_own_scopes():
    configured_native_social(social)
    grant = dict(social_media.binding(), localOwner=False, peerId="20002")
    manual = social_media.store("notes.txt","text/plain",b"owner")
    received = social_media.store("incoming.txt","text/plain",b"chat",source_ref=["20002","1","2"])
    assert social_media.listing()==[manual]
    with pytest.raises(SocialError):
        social_media.payload(manual["mediaId"],expected=grant)
    assert social_media.payload(received["mediaId"],expected=grant)
    with pytest.raises(SocialError):
        social_media.payload(received["mediaId"],expected={**grant,"peerId":"30003"})
    assert social_media.payload(manual["mediaId"],expected={**grant,"localOwner":True})
    (social_media._root()/(manual["mediaId"]+".bin")).write_bytes(b"other")
    with pytest.raises(SocialError):
        social_media.payload(manual["mediaId"])


def test_hidden_fetches_cannot_permanently_fill_the_players_library(monkeypatch):
    configured_native_social(social)
    monkeypatch.setattr(social_media, "MAX_TOTAL", 12)
    owner = social_media.store("draft.txt", "text/plain", b"keep")
    def fetch(message_id):
        return social_media.store("source.txt", "text/plain", b"file", audience="friend",
                                  source_ref=["20002", message_id, "3"])

    first, second = fetch("1"), fetch("2")
    assert fetch("1") == first
    root = social_media._root()
    os.utime(root / (first["mediaId"] + ".bin"), (1, 1))
    updated = social_media.store("new.txt", "text/plain", b"next")
    assert {item["mediaId"] for item in social_media.listing()} == {owner["mediaId"], updated["mediaId"]}
    assert social_media.payload(owner["mediaId"])["dataBase64"] == "a2VlcA=="
    assert social_media.payload(second["mediaId"], audience="friend")["dataBase64"] == "ZmlsZQ=="
    with pytest.raises(SocialError):
        social_media.payload(first["mediaId"], audience="friend")
    # A request that could never fit must leave the remaining cache alone.
    with pytest.raises(SocialError):
        social_media.store("too-big.txt", "text/plain", b"123456")
    assert fetch("2") == second


def test_qq_media_cache_never_trusts_or_removes_an_altered_copy(monkeypatch):
    configured_native_social(social)
    item = social_media.store("incoming.txt", "text/plain", b"file", source_ref=["20002", "1", "3"])
    path = social_media._root() / (item["mediaId"] + ".bin")
    path.write_bytes(b"edit")
    monkeypatch.setattr(social_media, "MAX_TOTAL", 4)
    with pytest.raises(SocialError):
        social_media.store("incoming.txt", "text/plain", b"file", source_ref=["20002", "1", "3"])
    assert path.read_bytes() == b"edit"
