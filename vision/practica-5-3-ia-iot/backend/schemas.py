from pydantic import BaseModel, ConfigDict, Field, field_validator


class VoiceProposal(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    valido: bool
    transcripcion: str = Field(max_length=300)
    codigo: str | None
    duracion_ms: int = Field(ge=0, le=1000)

    @field_validator("transcripcion")
    @classmethod
    def trim_transcript(cls, value: str) -> str:
        value = value.strip()
        if len(value) < 2:
            raise ValueError("La transcripción está vacía o es demasiado corta.")
        return value

    @field_validator("codigo")
    @classmethod
    def trim_code(cls, value: str | None) -> str | None:
        return value.strip().upper() if value else None
