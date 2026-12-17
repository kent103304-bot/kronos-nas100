from pathlib import Path
import re
from types import SimpleNamespace

import pandas as pd
import pytest
from flask import Flask

import analytics


@pytest.fixture
def lab(tmp_path, monkeypatch):
    root = tmp_path / 'Kronos 微調'
    data = root / 'data'
    data.mkdir(parents=True)
    monkeypatch.setattr(analytics, 'DATA', data)
    monkeypatch.setattr(analytics, 'FINETUNE_DIR', root / 'finetune_csv')
    monkeypatch.setattr(analytics, '_hf_snapshot_path', lambda _: None)
    monkeypatch.setattr(analytics.vest_nas100, 'describe_inventory', lambda: [])
    model = dict(name='small', params='24.7M', context_length=512,
                 model_id='model', tokenizer_id='tokenizer')
    ui = SimpleNamespace(
        AVAILABLE_MODELS={'kronos-small': model},
        load_data_file=lambda path: (pd.read_csv(path, parse_dates=['timestamps']), None),
    )
    app = Flask(__name__)
    analytics.install(app, ui, lambda: None)
    return app.test_client()


@pytest.mark.parametrize('params, minimum', [
    ({}, 2034),
    ({'lookback': 60, 'pred_len': 12}, 487),
])
def test_finetune_minimum_and_launcher(lab, monkeypatch, params, minimum):
    """The last rejected input and the first usable one straddle a validation window."""
    if not params:
        assert lab.get('/api/finetune-status').get_json()['recommended_min_rows'] == minimum
    src = analytics.DATA / 'Vest_NAS100_5m.csv'
    bars = pd.DataFrame({
        'timestamps': pd.date_range('2026-01-01', periods=minimum, freq='5min'),
        'open': 10., 'high': 12., 'low': 8., 'close': 10., 'volume': 2.,
    })
    bars.iloc[:-1].to_csv(src, index=False)
    rejected = lab.post('/api/finetune-prepare', json=params)
    assert rejected.status_code == 400
    assert rejected.get_json()['min_rows'] == minimum
    assert not analytics.FINETUNE_DIR.exists()

    bars.to_csv(src, index=False)
    response = lab.post('/api/finetune-prepare', json=params)
    assert response.status_code == 200
    result = response.get_json()
    launcher = Path(result['launcher_path'])
    script = launcher.read_text(encoding='utf-8')
    # Resolve the actual quoted Windows argument independently of the caller's cwd.
    arg = re.search(r'--config "%~dp0([^"]+)"', script).group(1)
    config_path = launcher.parent / arg.replace('\\', '/')
    assert config_path == Path(result['config_path'])

    monkeypatch.syspath_prepend(str(analytics.ROOT / 'finetune_csv'))
    from config_loader import CustomFinetuneConfig
    import finetune_base_model
    import finetune_tokenizer

    config = CustomFinetuneConfig(config_path)
    assert Path(config.data_path) == Path(result['dataset_path'])
    assert Path(config.finetuned_tokenizer_path) == Path(config.tokenizer_best_model_path)
    assert (pd.read_csv(config.data_path)['amount'] == 20).all()
    for module in (finetune_tokenizer, finetune_base_model):
        train, val, *_ = module.create_dataloaders(config)
        assert next(iter(train))[0].shape[0] == config.batch_size
        assert next(iter(val))[0].shape[0] > 0
