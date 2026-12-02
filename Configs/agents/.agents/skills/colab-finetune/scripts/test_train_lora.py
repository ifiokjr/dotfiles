"""Tests for the parts of train_lora.py that need no GPU. Run: python3 test_train_lora.py"""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import train_lora as ft  # noqa: E402

LABELS = ("yes", "no")


def write_jsonl(rows: list[object]) -> str:
    handle = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False, encoding="utf-8")
    with handle:
        for row in rows:
            handle.write(json.dumps(row) + "\n")
    return handle.name


def example(answer: str) -> dict:
    return {
        "messages": [
            {"role": "user", "content": "Changed: docs/a.md. Job: ios. Run it?"},
            {"role": "assistant", "content": answer},
        ]
    }


class MatchLabel(unittest.TestCase):
    def test_accepts_a_label_followed_by_punctuation_or_text(self):
        self.assertEqual(ft.match_label("Yes.", LABELS), "yes")
        self.assertEqual(ft.match_label(" 'NO'\n", LABELS), "no")
        self.assertEqual(ft.match_label("no, only docs changed", LABELS), "no")

    def test_rejects_text_that_only_starts_like_a_label(self):
        self.assertIsNone(ft.match_label("notable change", LABELS))
        self.assertIsNone(ft.match_label("", LABELS))
        self.assertIsNone(ft.match_label("I think yes", LABELS))

    def test_prefers_the_longer_label(self):
        self.assertEqual(ft.match_label("no-op", ("no", "no-op")), "no-op")


class ScoreDecisions(unittest.TestCase):
    def test_counts_each_outcome_and_keeps_invalid_answers_apart(self):
        scores = ft.score_decisions(
            ["yes", "yes", "no", "no", "yes"], ["yes", "no", "no", "yes", None], "yes"
        )
        self.assertEqual(scores["true_positive"], 1)
        self.assertEqual(scores["false_negative"], 1)
        self.assertEqual(scores["true_negative"], 1)
        self.assertEqual(scores["false_positive"], 1)
        self.assertEqual(scores["invalid"], 1)
        self.assertEqual(scores["false_negative_rate"], 0.5)
        self.assertEqual(scores["accuracy"], 0.4)

    def test_empty_input_has_zero_rates(self):
        scores = ft.score_decisions([], [], "yes")
        self.assertEqual(scores["accuracy"], 0.0)
        self.assertEqual(scores["false_negative_rate"], 0.0)


class ChooseQuantisation(unittest.TestCase):
    def test_picks_full_precision_when_it_fits(self):
        self.assertEqual(ft.choose_quantisation(8_000_000_000, 80, "auto"), "none")

    def test_falls_back_to_four_bit(self):
        self.assertEqual(ft.choose_quantisation(31_000_000_000, 80, "auto"), "4bit")

    def test_refuses_a_model_that_cannot_fit(self):
        with self.assertRaises(SystemExit):
            ft.choose_quantisation(763_000_000_000, 80, "auto")

    def test_does_not_override_an_explicit_choice(self):
        with self.assertRaises(SystemExit):
            ft.choose_quantisation(70_000_000_000, 80, "none")


class LoadExamples(unittest.TestCase):
    def test_reads_valid_rows_and_honours_the_limit(self):
        path = write_jsonl([example("yes"), example("no"), example("yes")])
        self.assertEqual(len(ft.load_examples(path, LABELS, 0)), 3)
        self.assertEqual(len(ft.load_examples(path, LABELS, 2)), 2)

    def test_rejects_an_answer_outside_the_labels(self):
        with self.assertRaises(SystemExit) as raised:
            ft.load_examples(write_jsonl([example("maybe")]), LABELS, 0)
        self.assertIn(":1:", str(raised.exception))

    def test_rejects_a_row_that_does_not_end_with_the_assistant(self):
        row = {"messages": [{"role": "user", "content": "a"}, {"role": "user", "content": "b"}]}
        with self.assertRaises(SystemExit):
            ft.load_examples(write_jsonl([row]), (), 0)

    def test_rejects_an_empty_file(self):
        with self.assertRaises(SystemExit):
            ft.load_examples(write_jsonl([]), (), 0)


class ReadSettings(unittest.TestCase):
    def test_requires_a_model(self):
        with self.assertRaises(SystemExit):
            ft.read_settings({})

    def test_first_label_is_the_default_positive(self):
        settings = ft.read_settings({"FT_MODEL": "m", "FT_LABELS": "Yes, no"})
        self.assertEqual(settings.labels, LABELS)
        self.assertEqual(settings.positive, "yes")

    def test_rejects_a_positive_label_that_is_not_listed(self):
        with self.assertRaises(SystemExit):
            ft.read_settings({"FT_MODEL": "m", "FT_LABELS": "yes,no", "FT_POSITIVE": "run"})


if __name__ == "__main__":
    unittest.main()
