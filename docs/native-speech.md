# Native speech

Recorder AI and Notetaker AI compile [NativeSpeech.swift](../Sources/Reel/Processing/NativeSpeech.swift) in ReelAppRuntime. It resolves Apple speech locales, prepares requested modules and closes file analyzers. The same file provides live PCM conversion for meeting audio, dictation and saved recordings, plus linear RMS for microphone meters. Callers retain the converter across buffers and choose priming, format and display scale. Apps choose recognizers, permissions, fallback order, retention, transcript segmentation and storage.

An app in another Git repository can compile a pinned source copy without adding a package dependency. From this checkout, supply the destination file in the consuming app's source directory and a reviewed Reel commit.

```sh
scripts/sync-native-speech.sh --update "$destination/NativeSpeech.swift" "$revision"
scripts/sync-native-speech.sh --check "$destination/NativeSpeech.swift"
```

Commit both the source and the consumer's root `native-speech.pin`. Include the [MIT notice](../LICENSE). The check reads committed bytes from this local Git repository and fails on drift. Builds use only the checked-in source. Make common changes here first and run `swift test --filter 'Native(Speech|PCM)Tests'` with synthetic audio.
