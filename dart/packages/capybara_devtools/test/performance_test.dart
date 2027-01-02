import 'dart:ui' show FrameTiming;

import 'package:capybara_devtools/src/core/client.dart';
import 'package:capybara_devtools/src/performance/plugin.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_socket.dart';

/// The engine's clock at the time of day the tests start: it counts from when the device did.
const int _engine = 5000000;
final DateTime _start = DateTime.fromMillisecondsSinceEpoch(1798850000000);

FrameTiming _frame(int number, {required int at, int build = 2000, int raster = 3000}) {
  final start = _engine + at;
  final done = start + build + 500 + raster;
  return FrameTiming(
    vsyncStart: start - 200,
    buildStart: start,
    buildFinish: start + build,
    rasterStart: start + build + 500,
    rasterFinish: done,
    rasterFinishWallTime: _start.microsecondsSinceEpoch + (done - _engine),
    frameNumber: number,
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  List<Map<String, Object?>> measure(
    void Function(FakeAsync async, PerformancePlugin plugin) body, {
    double Function()? rate,
  }) {
    late FakeServer server;
    fakeAsync((async) {
      server = FakeServer();
      final plugin = PerformancePlugin(refreshRate: rate ?? () => 60, now: () => _start.add(async.elapsed));
      final client = CapybaraClient(
        session: {'appName': 'Test', 'platform': 'macos'},
        targets: () => [Uri.parse('ws://127.0.0.1:7357/client')],
        plugins: [plugin],
        connect: server.connect,
      )..start();
      async.flushMicrotasks();
      server.last.receive({'t': 'welcome', 'lastSeq': 0});
      async.elapse(const Duration(milliseconds: 100));
      body(async, plugin);
      async.elapse(const Duration(seconds: 2));
      client.stop();
      async.elapse(const Duration(seconds: 1));
    });
    return server.last.events.where((event) => '${event['kind']}'.startsWith('perf.')).toList();
  }

  List<Map<String, Object?>> payloads(List<Map<String, Object?>> events, String kind) => [
    for (final event in events)
      if (event['kind'] == kind) (event['payload']! as Map).cast<String, Object?>(),
  ];

  test('says what it measures with, and at which rate the display draws', () {
    final env = payloads(measure((_, _) {}, rate: () => 120), 'perf.env').single;
    expect(env, {
      'source': 'sdk',
      'build': 'development',
      'timeOrigin': _start.millisecondsSinceEpoch,
      'refreshRate': 120.0,
    });
  });

  test('adds a second of frames up, with the rate they came at', () {
    final events = measure((_, plugin) {
      plugin.onTimings([for (var i = 0; i < 50; i++) _frame(i, at: i * 16667, build: i == 20 ? 40000 : 2000)]);
    });
    final sample = ((payloads(events, 'perf.samples').single['samples']! as List).single as Map)['values'] as Map;
    expect(sample, {'frames': 50, 'jank': 1, 'build': 2.0, 'raster': 3.0, 'fps': 60});
  });

  test('sends each late frame at the time of the session it began', () {
    final events = measure((_, plugin) {
      plugin.onTimings([_frame(7, at: 300000, build: 44000, raster: 7000), _frame(8, at: 400000)]);
    });
    expect(payloads(events, 'perf.frame'), [
      {'type': 'flutter', 'start': 300.0, 'duration': 51.7, 'build': 44.0, 'raster': 7.0, 'budget': 16.7, 'number': 7},
    ]);
  });

  test('holds a frame to what the display gives one: 8.3 ms at 120 Hz', () {
    List<Object?> late(double rate) => payloads(
      measure((_, plugin) => plugin.onTimings([_frame(1, at: 0, raster: 12000)]), rate: () => rate),
      'perf.frame',
    );
    expect(late(120), hasLength(1));
    expect(late(60), isEmpty);
  });

  test('sends the ten latest of many, and counts the rest', () {
    final frames = payloads(
      measure((_, plugin) {
        plugin.onTimings([for (var i = 0; i < 25; i++) _frame(i, at: i * 60000, build: 20000 + i * 1000)]);
      }),
      'perf.frame',
    );
    expect([for (final frame in frames) frame['number']], [for (var i = 15; i < 25; i++) i]);
    expect(frames.first['skipped'], 15);
    expect(frames[1].containsKey('skipped'), isFalse);
  });

  test('takes a pause for rest, and a frame that took long for slowness', () {
    num? fps(List<FrameTiming> frames) {
      final events = measure((_, plugin) => plugin.onTimings(frames));
      return (((payloads(events, 'perf.samples').single['samples']! as List).single as Map)['values'] as Map)['fps']
          as num?;
    }

    // Two bursts half a second apart.
    expect(fps([for (var i = 0; i < 10; i++) _frame(i, at: i * 16667 + (i >= 5 ? 500000 : 0))]), 60);
    expect(fps([for (var i = 0; i < 6; i++) _frame(i, at: i * 300000, build: 290000)]), 3);
    expect(fps([_frame(1, at: 0), _frame(2, at: 500000)]), isNull);
  });

  test('keeps a little while Capybara is not there, and leaves the rest of the buffer to the app', () {
    fakeAsync((async) {
      final server = FakeServer();
      final plugin = PerformancePlugin(refreshRate: () => 60, now: () => _start.add(async.elapsed));
      final client = CapybaraClient(
        session: {'appName': 'Test', 'platform': 'macos'},
        targets: () => [Uri.parse('ws://127.0.0.1:7357/client')],
        plugins: [plugin],
        connect: server.connect,
      )..log('info', ['started']);
      // Ten late frames a second for ten minutes.
      for (var second = 0; second < 600; second++) {
        plugin.onTimings([for (var i = 0; i < 10; i++) _frame(second * 10 + i, at: second * 1000000, build: 50000)]);
        async.elapse(const Duration(seconds: 1));
      }
      client.start();
      async.flushMicrotasks();
      server.last.receive({'t': 'welcome', 'lastSeq': 0});
      // The app is at rest by now: nothing it draws brings them along.
      async.elapse(const Duration(seconds: 1));
      final events = server.last.events;
      expect([for (final event in events) event['kind']], containsAllInOrder(['perf.env', 'log', 'perf.frame']));
      final frames = events.where((event) => event['kind'] == 'perf.frame').toList();
      expect(frames.length, lessThanOrEqualTo(100));
      expect((frames.last['payload']! as Map)['number'], 5999);
      // Dated when it was drawn, not when it was sent.
      expect(frames.last['ts'], _start.millisecondsSinceEpoch + 600000);
      client.stop();
      async.elapse(const Duration(seconds: 1));
    });
  });

  test('tells of another display rate when it changes', () {
    var rate = 60.0;
    final events = measure((async, plugin) {
      plugin.onTimings([_frame(1, at: 0)]);
      async.elapse(const Duration(seconds: 2));
      rate = 120;
      plugin.onTimings([_frame(2, at: 2000000)]);
    }, rate: () => rate);
    expect([for (final env in payloads(events, 'perf.env')) env['refreshRate']], [60.0, 120.0]);
  });
}
