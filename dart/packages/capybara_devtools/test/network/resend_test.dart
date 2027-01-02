import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:capybara_devtools/src/network/http_io.dart';
import 'package:capybara_devtools/src/network/recorder.dart';
import 'package:capybara_devtools/src/network/resend.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

void main() {
  late Recorded recorded;
  late HttpServer server;
  late String origin;
  late ({void Function() check, void Function() remove}) overrides;
  final asked = <(String, String, HttpHeaders, String)>[];
  final send = ResendPlugin().commands['send']!;

  setUp(() async {
    recorded = Recorded();
    activeRecorder = recorded.recorder;
    HttpOverrides.global = null;
    overrides = installHttpOverrides();
    asked.clear();
    server = await HttpServer.bind('127.0.0.1', 0);
    origin = 'http://127.0.0.1:${server.port}';
    server.listen((request) async {
      asked.add((request.method, request.uri.toString(), request.headers, await utf8.decodeStream(request)));
      request.response
        ..statusCode = 201
        ..headers.contentType = ContentType.json
        ..write('{"ok":true}');
      await request.response.close();
    });
  });
  tearDown(() async {
    overrides.remove();
    activeRecorder = null;
    await server.close(force: true);
  });

  Future<void> answered(int count) async {
    for (var i = 0; i < 200 && recorded.of('network.response').length < count; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
  }

  test('sends what it is given through the app’s client, recorded as sent again', () async {
    final result =
        await send({
              'url': '$origin/items?a=1',
              'method': 'POST',
              'headers': {'X-Token': 's3cret', 'content-type': 'application/json'},
              'body': '{"name":"Trà"}',
              'of': 'dart-1',
            })
            as Map;
    await answered(1);
    expect(asked.single.$1, 'POST');
    expect(asked.single.$2, '/items?a=1');
    expect(asked.single.$3.value('x-token'), 's3cret');
    expect(asked.single.$4, '{"name":"Trà"}');
    final request = recorded.of('network.request').single;
    expect(request['id'], result['id']);
    expect(request['resent'], {'of': 'dart-1'});
    expect(request['body'], containsPair('text', '{"name":"Trà"}'));
    expect(recorded.of('network.response').single, containsPair('status', 201));
    // The app's next one is its own.
    final client = HttpClient();
    await (await (await client.getUrl(Uri.parse('$origin/own'))).close()).drain<void>();
    client.close();
    expect(recorded.of('network.request').last.containsKey('resent'), isFalse);
  });

  test('sends the fields of a form', () async {
    await send({
      'url': '$origin/up',
      'method': 'POST',
      'form': [
        ['title', 'Trip'],
        ['a"b', '2'],
      ],
    });
    await answered(1);
    expect(asked.single.$3.contentType!.mimeType, 'multipart/form-data');
    final boundary = asked.single.$3.contentType!.parameters['boundary'];
    expect(
      asked.single.$4,
      '--$boundary\r\ncontent-disposition: form-data; name="title"\r\n\r\nTrip\r\n'
      '--$boundary\r\ncontent-disposition: form-data; name="a%22b"\r\n\r\n2\r\n--$boundary--\r\n',
    );
  });

  test('records why it failed, and throws nothing into the app', () async {
    await server.close(force: true);
    final result = await send({'url': '$origin/gone', 'method': 'GET', 'headers': <String, Object?>{}}) as Map;
    for (var i = 0; i < 200 && recorded.of('network.error').isEmpty; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(recorded.of('network.error').single['id'], result['id']);
    expect(() => send({'url': '/items'}), throwsFormatException);
  });
}
