-- What transcribing the recording cost, in US dollars: the price ElevenLabs reports with every
-- transcription (its fiat-cost-before-overages header), summed when the recording is transcribed
-- again. NULL: transcribed before the cost was kept, or not transcribed yet.
ALTER TABLE recordings ADD COLUMN transcription_cost_usd REAL;
