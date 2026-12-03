"""Manual answer mode: interviewer audio is transcribed but never auto-answered.

The web client sends ``interviewer_audio_start`` with ``autoAnswer: false``;
the user then picks a transcript section and sends ``interviewer_question``.
"""
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from app.main import app
from app.models.ai_response import AIInterviewResponse
from app.models.interview import MAX_QUESTION_CHARS

WAV = b"RIFF" + b"\x00\x00\x00\x00" + b"WAVE" + b"\x00" * 64


def _auth(client) -> None:
    client.post(
        "/api/auth/register",
        json={"email": "ws-manual@example.com", "password": "Passw0rd123", "name": "WS"},
    )


def _guidance(question: str = "What is a Saga?") -> AIInterviewResponse:
    return AIInterviewResponse(
        question=question,
        questionType="technical",
        answerPoints=["Define Saga", "Explain compensation"],
        responseLength="medium",
    )


def _setup(ai_cls, stt_factory, text: str) -> AsyncMock:
    analyze = AsyncMock(return_value=_guidance())
    ai_cls.return_value.analyze = analyze
    ai_cls.return_value.last_warning = None
    ai_cls.return_value.last_usage = {}
    ai_cls.return_value.response_length = "medium"
    stt_factory.return_value = type(
        "FakeSTT", (), {"transcribe": AsyncMock(return_value=text)}
    )()
    return analyze


def _until(ws, wanted: str, limit: int = 12) -> list[dict]:
    seen = []
    for _ in range(limit):
        msg = ws.receive_json()
        seen.append(msg)
        if msg.get("type") == wanted:
            break
    return seen


@patch("app.api.websocket.get_stt_provider")
@patch("app.api.websocket.AIService")
def test_manual_mode_transcribes_without_answering(ai_cls, stt_factory) -> None:
    analyze = _setup(ai_cls, stt_factory, "Can you explain the Saga pattern?")
    with TestClient(app) as client:
        _auth(client)
        with client.websocket_connect("/ws/interview") as ws:
            ws.receive_json()
            ws.send_json(
                {"type": "interviewer_audio_start", "mimeType": "audio/wav", "autoAnswer": False}
            )
            ws.send_bytes(WAV)
            ws.send_json({"type": "audio_flush", "mimeType": "audio/wav"})
            seen = _until(ws, "stt_transcript")
            # The status right after the transcript says "listening", never "Question detected".
            seen += _until(ws, "status")
            ws.send_json({"type": "ping"})
            seen += _until(ws, "pong")

    finals = [m for m in seen if m.get("type") == "stt_transcript"]
    assert finals and finals[0]["text"] == "Can you explain the Saga pattern?"
    assert not any(m.get("type") in ("ai_guidance", "ai_stream_start") for m in seen)
    assert not any("Question detected" in str(m.get("message", "")) for m in seen)
    assert any("(transcribed)" in str(m.get("message", "")) for m in seen)
    assert analyze.await_count == 0


@patch("app.api.websocket.get_stt_provider")
@patch("app.api.websocket.AIService")
def test_manual_generate_answers_long_question_without_echo(ai_cls, stt_factory) -> None:
    analyze = _setup(ai_cls, stt_factory, "")
    long_question = "\n".join(f"Line {i}: the system must handle requirement {i}." for i in range(90))
    long_question += "\nHow would you design it?"
    assert 4000 < len(long_question) < MAX_QUESTION_CHARS
    with TestClient(app) as client:
        _auth(client)
        with client.websocket_connect("/ws/interview") as ws:
            ws.receive_json()
            ws.send_json(
                {"type": "interviewer_audio_start", "mimeType": "audio/wav", "autoAnswer": False}
            )
            ws.receive_json()
            ws.send_json({"type": "interviewer_question", "text": long_question, "echo": False})
            seen = _until(ws, "ai_guidance")

    assert any(m.get("type") == "ai_guidance" for m in seen)
    assert not any(m.get("type") == "stt_transcript" for m in seen), "echo:false must not echo"
    assert analyze.await_count == 1
    assert analyze.call_args.args[0] == long_question, "the whole question reaches the AI"


@patch("app.api.websocket.get_stt_provider")
@patch("app.api.websocket.AIService")
def test_default_mode_still_auto_answers(ai_cls, stt_factory) -> None:
    analyze = _setup(ai_cls, stt_factory, "Can you explain the Saga pattern?")
    with TestClient(app) as client:
        _auth(client)
        with client.websocket_connect("/ws/interview") as ws:
            ws.receive_json()
            ws.send_json({"type": "interviewer_audio_start", "mimeType": "audio/wav"})
            ws.send_bytes(WAV)
            ws.send_json({"type": "audio_flush", "mimeType": "audio/wav"})
            seen = _until(ws, "ai_guidance", limit=20)

    assert any(m.get("type") == "ai_guidance" for m in seen)
    assert analyze.await_count == 1
