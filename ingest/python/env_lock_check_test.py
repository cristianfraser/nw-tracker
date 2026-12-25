import unittest

from env_lock_check import differences

REGISTRY = {"registry": "https://example.test/simple"}
LOCK = {
    "package": [
        {"name": "project", "version": "0.0.0", "source": {"virtual": "."}, "dependencies": [{"name": "calendars"}, {"name": "reader_kit"}]},
        {
            "name": "calendars",
            "version": "4.1",
            "source": REGISTRY,
            "dependencies": [{"name": "dates"}, {"name": "numbers", "marker": "python_full_version < '3.12'"}, {"name": "windows-only", "marker": "sys_platform == 'win32'"}],
        },
        {"name": "reader-kit", "version": "2.0", "source": REGISTRY},
        {"name": "dates", "version": "1.5", "source": REGISTRY},
        {"name": "numbers", "version": "2.4", "source": REGISTRY},
        {"name": "numbers", "version": "2.5", "source": REGISTRY},
        {"name": "windows-only", "version": "1.0", "source": REGISTRY},
    ]
}
SYNCED = {"calendars": "4.1", "reader-kit": "2.0", "dates": "1.5", "numbers": "2.5"}


class EnvLockCheckTest(unittest.TestCase):
    def test_a_synced_environment_differs_in_nothing(self) -> None:
        self.assertEqual(differences(LOCK, SYNCED), [])

    def test_packages_added_to_the_lock_since_are_named_with_what_they_need(self) -> None:
        self.assertEqual(differences(LOCK, {"reader-kit": "2.0"}), ["calendars 4.1 is missing", "dates 1.5 is missing"])

    def test_an_installed_package_at_another_version_is_named(self) -> None:
        self.assertEqual(
            differences(LOCK, {**SYNCED, "reader-kit": "1.9", "numbers": "2.3"}),
            ["numbers is 2.3, not 2.4 or 2.5", "reader-kit is 1.9, not 2.0"],
        )


if __name__ == "__main__":
    unittest.main()
