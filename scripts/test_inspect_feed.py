"""Offline tests for scripts/inspect-feed (no network). Run: python3 -m unittest discover -s scripts -p 'test_*.py'"""
import base64
import importlib.machinery
import importlib.util
import os
import struct
import unittest

_path = os.path.join(os.path.dirname(__file__), "inspect-feed")
_loader = importlib.machinery.SourceFileLoader("inspect_feed", _path)
_spec = importlib.util.spec_from_loader("inspect_feed", _loader)
inspect_feed = importlib.util.module_from_spec(_spec)
_loader.exec_module(inspect_feed)

# Public snapshot of the devnet SOL/USD PriceUpdateV2 account (owner = Pyth receiver), 28 Nov 2026.
SNAPSHOT = base64.b64decode("IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bRk12KUBAAAABdYcAAAAAAD4////x7wKawAAAADGvAprAAAAABbP9aUBAAAAt7wbAAAAAAAYqGwfAAAAAAA=")
SOL_USD = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d"


def synthetic(price=150_00000000, conf=5_000_000, expo=-8, pub=1_800_000_002, prev=1_800_000_001, partial=False):
    head = inspect_feed.DISCRIMINATOR + bytes(32) + (b"\x00\x05" if partial else b"\x01")
    body = bytes.fromhex(SOL_USD) + struct.pack("<qQiqqqQQ", price, conf, expo, pub, prev, price, conf, 7)
    return (head + body).ljust(134, b"\x00")[:134]


class DecodeTests(unittest.TestCase):
    def test_real_snapshot(self):
        d = inspect_feed.decode(SNAPSHOT)
        self.assertEqual(d["verification"], "Full")
        self.assertEqual(d["feed_id"], SOL_USD)
        self.assertEqual(d["publish_time"], 1795865799)
        self.assertLess(d["prev_publish_time"], d["publish_time"])
        self.assertAlmostEqual(d["price"] * 10 ** d["exponent"], 70.77377305, places=8)

    def test_partial_and_errors(self):
        self.assertEqual(inspect_feed.decode(synthetic(partial=True))["verification"], "Partial")
        bad = bytearray(synthetic()); bad[0] ^= 0xFF
        with self.assertRaises(inspect_feed.DecodeError):
            inspect_feed.decode(bytes(bad))
        with self.assertRaises(inspect_feed.DecodeError):
            inspect_feed.decode(synthetic()[:100])
        weird = bytearray(synthetic()); weird[40] = 9
        with self.assertRaises(inspect_feed.DecodeError):
            inspect_feed.decode(bytes(weird))


class BoundaryRuleTests(unittest.TestCase):
    def test_boundary(self):
        d = inspect_feed.decode(synthetic(pub=1000, prev=990))
        self.assertTrue(inspect_feed.boundary_ok(d, 1000))   # expiry == publish_time
        self.assertTrue(inspect_feed.boundary_ok(d, 991))
        self.assertFalse(inspect_feed.boundary_ok(d, 990))   # expiry == prev: the earlier update owns it
        self.assertFalse(inspect_feed.boundary_ok(d, 1001))  # expiry after this update
        same = inspect_feed.decode(synthetic(pub=1000, prev=1000))
        self.assertFalse(inspect_feed.boundary_ok(same, 1000))

    def test_report_lines(self):
        d = inspect_feed.decode(synthetic())
        lines = inspect_feed.report(inspect_feed.PYTH_RECEIVER, d, 1_800_000_010, 1_800_000_002)
        self.assertTrue(lines[0].startswith("owner_is_receiver=True verification=Full"))
        self.assertIn("conf_ratio_bps=3.33", lines[1])
        self.assertIn("gap_s=1 age_s=8", lines[2])
        self.assertEqual(lines[3], "boundary rule prev < 1800000002 <= publish: True")
        other = inspect_feed.report("11111111111111111111111111111111", d, 0)
        self.assertTrue(other[0].startswith("owner_is_receiver=False"))
        self.assertEqual(len(other), 3)


if __name__ == "__main__":
    unittest.main()
