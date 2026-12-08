"""Configuration for the 30-minute stock pipeline, Cloudflare D1, and S3/R2 storage."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import List

from dotenv import load_dotenv


ROOT_DIR = Path(__file__).resolve().parent.parent


KLSE_DEFAULT_SYMBOLS = ["1155", "1295", "5347", "5183", "5296", "5102", "0166"]

KLSE_NAMES = {
    "1155": ("MAYBANK", "Malayan Banking Berhad"),
    "1295": ("PBBANK", "Public Bank Berhad"),
    "5347": ("TENAGA", "Tenaga Nasional Berhad"),
    "5183": ("PCHEM", "Petronas Chemicals Group Berhad"),
    "5296": ("MRDIY", "MR D.I.Y. Group (M) Berhad"),
    "5102": ("GCB", "Guan Chong Berhad"),
    "0166": ("INARI", "Inari Amertron Berhad"),
    "FBMKLCI": ("KLCI", "FTSE Bursa Malaysia KLCI"),
}


@dataclass
class PipelineConfig:
    symbols: List[str] = field(default_factory=lambda: list(KLSE_DEFAULT_SYMBOLS))
    lookback_days: int = 420
    gemini_api_key: str = ""
    gemini_model: str = "gemini-3.5-flash-lite"

    # Cloudflare D1 (Cardless Serverless SQLite, 5 GB free / 100K writes/day)
    cf_account_id: str = ""
    cf_d1_database_id: str = ""
    cf_api_token: str = ""

    # Optional S3 / Cloudflare R2 settings
    s3_endpoint_url: str = ""
    s3_bucket: str = ""
    s3_access_key_id: str = ""
    s3_secret_access_key: str = ""
    s3_region: str = "auto"
    s3_prefix: str = ""

    # Local output mirror (used for local SQLite D1 simulation, JSON fallback, and tests)
    local_data_dir: Path = ROOT_DIR / "data"
    state_file: Path = ROOT_DIR / "data" / "pipeline_state.json"

    @property
    def d1_configured(self) -> bool:
        return bool(self.cf_account_id and self.cf_d1_database_id and self.cf_api_token)

    @property
    def s3_configured(self) -> bool:
        return bool(
            self.s3_bucket and self.s3_access_key_id and self.s3_secret_access_key
        )


def load_config() -> PipelineConfig:
    load_dotenv(ROOT_DIR / ".env")
    sibling_env = ROOT_DIR.parent / "antigravity-demo" / ".env"
    if sibling_env.exists():
        load_dotenv(sibling_env, override=False)

    raw_symbols = os.getenv("STOCK_SYMBOLS", ",".join(KLSE_DEFAULT_SYMBOLS))
    symbols = [s.strip().upper() for s in raw_symbols.split(",") if s.strip()]

    return PipelineConfig(
        symbols=symbols,
        lookback_days=int(os.getenv("LOOKBACK_DAYS", "420")),
        gemini_api_key=os.getenv("GEMINI_API_KEY", ""),
        gemini_model=os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite"),
        cf_account_id=os.getenv("CLOUDFLARE_ACCOUNT_ID", ""),
        cf_d1_database_id=os.getenv("CLOUDFLARE_D1_DATABASE_ID", ""),
        cf_api_token=os.getenv("CLOUDFLARE_API_TOKEN", ""),
        s3_endpoint_url=os.getenv("R2_ENDPOINT_URL") or os.getenv("S3_ENDPOINT_URL", ""),
        s3_bucket=os.getenv("R2_BUCKET") or os.getenv("S3_BUCKET", ""),
        s3_access_key_id=os.getenv("R2_ACCESS_KEY_ID") or os.getenv("AWS_ACCESS_KEY_ID", ""),
        s3_secret_access_key=os.getenv("R2_SECRET_ACCESS_KEY") or os.getenv("AWS_SECRET_ACCESS_KEY", ""),
        s3_region=os.getenv("S3_REGION", "auto"),
        s3_prefix=os.getenv("S3_PREFIX", "").strip("/"),
    )
