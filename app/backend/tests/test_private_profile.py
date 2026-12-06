import os

import pytest

from app.core.private_profile import _PREVIOUS_DIRECTORY, _profile_key, migrate_private_stores, store_directory


def old_file(data, store, filename, content):
    destination = data.parent / _PREVIOUS_DIRECTORY / store / _profile_key(data) / filename
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(content)
    destination.chmod(0o600)
    return destination


def test_private_stores_import_once_and_remain_outside_the_archive(tmp_path):
    data = tmp_path / 'data'
    data.mkdir()
    credential = 'cred_' + 'f' * 32 + '.json'
    saved = {
        'social': ('accounts.json', b'cached account binding'),
        'credentials': (credential, b'profile-scoped secret'),
    }
    old_files = {k: old_file(data, k, *v) for k, v in saved.items()}
    old_file(tmp_path / 'another-profile', 'social', 'accounts.json', b'separate profile')
    migrate_private_stores(data)
    for store, (filename, content) in saved.items():
        target = store_directory(data, store) / filename
        assert not target.is_relative_to(data)
        assert target.read_bytes() == content
        assert old_files[store].read_bytes() == content
        if os.name != 'nt':
            assert target.stat().st_mode & 0o777 == 0o600
    social = store_directory(data, 'social')
    (social / 'accounts.json').write_bytes(b'current login choice')
    (store_directory(data, 'credentials') / credential).unlink()
    migrate_private_stores(data)
    assert (social / 'accounts.json').read_bytes() == b'current login choice'
    assert not (store_directory(data, 'credentials') / credential).exists()


@pytest.mark.skipif(os.name == 'nt', reason='Unsafe Unix permission fixture')
def test_failed_migration_does_not_publish_a_partial_private_store(tmp_path):
    data = tmp_path / 'data'
    first = 'cred_' + '0' * 32 + '.json'
    last = 'cred_' + '1' * 32 + '.json'
    old_file(data, 'credentials', first, b'valid token')
    unsafe = old_file(data, 'credentials', last, b'unsafe file')
    unsafe.chmod(0o644)
    with pytest.raises(PermissionError):
        migrate_private_stores(data)
    assert not store_directory(data, 'credentials').exists()
    unsafe.chmod(0o600)
    migrate_private_stores(data)
    assert sorted(p.name for p in store_directory(data, 'credentials').iterdir()) == [first, last]
