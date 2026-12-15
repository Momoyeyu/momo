from app.core.private_profile import _profile_key, store_directory


def test_private_stores_are_outside_the_portable_profile(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    target = store_directory(data, "social")
    assert target == tmp_path / ".momo-private" / _profile_key(data) / "social"
    assert not target.is_relative_to(data)
    assert ".momo-private" in str(target)


def test_store_directory_is_stable_for_a_profile(tmp_path):
    data = tmp_path / "data"
    assert store_directory(data, "social") == store_directory(data, "social")
    assert store_directory(data, "social") != store_directory(data, "credentials")
