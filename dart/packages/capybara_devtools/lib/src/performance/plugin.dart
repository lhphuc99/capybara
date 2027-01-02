import 'dart:async';
import 'dart:math';
import 'dart:ui' show FramePhase, FrameTiming, PlatformDispatcher;

import 'package:flutter/foundation.dart';
import 'package:flutter/scheduler.dart';

import '../core/client.dart';

/// Late frames sent a second, the latest; the rest are counted.
const int _perBatch = 10;

/// What is kept while Capybara is not there, the newest: the client keeps only so many events, and the app's own logs
/// and requests matter more.
const int _maxHeld = 100;

/// Frames further apart than this had nothing to draw between them.
const int _idleMicros = 250000;

/// Sends how the app draws to Capybara's Performance tab: a line of numbers for each second it draws in, and each frame
/// that took longer than the display gives one. It reads the timings Flutter collects anyway, once a second in a
/// release build, and asks for nothing of its own.
final class PerformancePlugin extends CapybaraPlugin {
  PerformancePlugin({double Function()? refreshRate, DateTime Function()? now})
    : _refreshRate = refreshRate ?? _displayRate,
      _now = now ?? DateTime.now;

  final double Function() _refreshRate;
  final DateTime Function() _now;
  PluginContext? _context;
  Timer? _timer;
  Timer? _waiting;
  final List<FrameTiming> _frames = [];
  final List<(String, Map<String, Object?>, int)> _held = [];
  double? _rate;
  late final int _startedAt;

  @override
  String get name => 'performance';

  @override
  void Function()? setup(PluginContext context) {
    _context = context..onConnected(_sendHeld);
    _startedAt = _now().millisecondsSinceEpoch;
    _listen();
    return () {
      _waiting?.cancel();
      _timer?.cancel();
      try {
        SchedulerBinding.instance.removeTimingsCallback(onTimings);
      } catch (_) {
        // The app never got as far as a binding.
      }
      _context = null;
      _held.clear();
    };
  }

  void _send(String kind, Map<String, Object?> payload) {
    final context = _context;
    if (context == null) return;
    if (context.connected) return context.emit(kind, payload);
    _held.add((kind, payload, _now().millisecondsSinceEpoch));
    if (_held.length > _maxHeld) _held.removeRange(0, _held.length - _maxHeld);
  }

  void _sendHeld() {
    for (final (kind, payload, ts) in _held) {
      _context?.emit(kind, payload, ts: ts);
    }
    _held.clear();
  }

  // The package starts before the app sets its binding up, and must not set up one of its own: the app's could be
  // another kind, as in integration tests.
  void _listen([int attempt = 0]) {
    try {
      SchedulerBinding.instance.addTimingsCallback(onTimings);
      _describe();
    } catch (_) {
      if (attempt < 100) _waiting = Timer(const Duration(milliseconds: 100), () => _listen(attempt + 1));
    }
  }

  void _describe() {
    _rate = _refreshRate();
    _context?.emit('perf.env', {
      'source': 'sdk',
      'build': kDebugMode ? 'development' : 'production',
      'timeOrigin': _startedAt,
      'refreshRate': _rate,
    });
  }

  @visibleForTesting
  void onTimings(List<FrameTiming> timings) {
    if (_context == null) return;
    _frames.addAll(timings);
    _timer ??= Timer(const Duration(seconds: 1), _flush);
  }

  void _flush() {
    _timer = null;
    if (_context == null || _frames.isEmpty) return;
    try {
      // Another display, or a phone that saves power, has another rate.
      if (_refreshRate() != _rate) _describe();
      final rate = _rate ?? 60;
      final budget = 1000000 / rate;
      final frames = [..._frames]
        ..sort(
          (a, b) => a.timestampInMicroseconds(FramePhase.buildStart) - b.timestampInMicroseconds(FramePhase.buildStart),
        );
      _frames.clear();
      final late = [
        for (final frame in frames)
          if (_slower(frame) > budget) frame,
      ];

      // The rate while it drew: a pause with nothing to draw is no slowness, a frame that took long is.
      var busy = 0;
      var gaps = 0;
      for (var i = 1; i < frames.length; i++) {
        final previous = frames[i - 1];
        final gap =
            frames[i].timestampInMicroseconds(FramePhase.buildStart) -
            previous.timestampInMicroseconds(FramePhase.buildStart);
        if (gap > max(_idleMicros, previous.totalSpan.inMicroseconds + 2 * budget)) continue;
        busy += gap;
        gaps++;
      }
      _send('perf.samples', {
        'source': 'flutter',
        'samples': [
          {
            't': _now().millisecondsSinceEpoch,
            'values': {
              'frames': frames.length,
              'jank': late.length,
              'build': _ninth([for (final frame in frames) frame.buildDuration.inMicroseconds]),
              'raster': _ninth([for (final frame in frames) frame.rasterDuration.inMicroseconds]),
              if (gaps >= 3 && busy > 0) 'fps': min((gaps * 1000000 / busy).round(), rate.round()),
            },
          },
        ],
      });

      final sent = ([...late]..sort((a, b) => _slower(b) - _slower(a))).take(_perBatch).toList()
        ..sort(
          (a, b) => a.timestampInMicroseconds(FramePhase.buildStart) - b.timestampInMicroseconds(FramePhase.buildStart),
        );
      for (final (index, frame) in sent.indexed) {
        _send('perf.frame', {
          'type': 'flutter',
          'start': _pageTime(frame),
          'duration': _ms(frame.totalSpan.inMicroseconds),
          'build': _ms(frame.buildDuration.inMicroseconds),
          'raster': _ms(frame.rasterDuration.inMicroseconds),
          'budget': _ms(budget.round()),
          'number': frame.frameNumber,
          if (index == 0 && late.length > sent.length) 'skipped': late.length - sent.length,
        });
      }
    } catch (_) {
      // Never throw into the app.
    }
  }

  /// A frame has the time of day it was done at, beside the engine's clock the rest of it is timed by.
  double _pageTime(FrameTiming frame) {
    final beforeDone =
        frame.timestampInMicroseconds(FramePhase.rasterFinish) - frame.timestampInMicroseconds(FramePhase.buildStart);
    final done = frame.timestampInMicroseconds(FramePhase.rasterFinishWallTime);
    return _ms(done - beforeDone - _startedAt * 1000);
  }

  static int _slower(FrameTiming frame) => max(frame.buildDuration.inMicroseconds, frame.rasterDuration.inMicroseconds);

  static double _ms(int micros) => (micros / 100).round() / 10;

  /// What nine of ten stay under.
  static double _ninth(List<int> micros) {
    micros.sort();
    return _ms(micros[min(micros.length - 1, (micros.length * 0.9).floor())]);
  }

  static double _displayRate() {
    final displays = PlatformDispatcher.instance.displays;
    final rate = displays.isEmpty ? 0.0 : displays.first.refreshRate;
    return rate >= 20 ? (rate * 100).round() / 100 : 60;
  }
}
